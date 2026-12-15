'use client';

/* Full-page editor of a manual journal entry (create, or change a draft with ?edit=<id>). No popups. It writes through
   /api/journal-entries; numbering, balance, period and account rules stay in the database functions
   (supabase/acc-schema-v25-vouchers-journals.sql). Two or more lines, each a debit or a credit; posting needs total
   debit = total credit. Receivables and payables are never offered (customer and supplier balances come from
   documents and vouchers). Output VAT, input VAT and inventory are offered marked as control accounts: posting to them
   needs Manage on Journal Entries, and the server decides. A draft may be saved unbalanced; Save and post is offered
   only when the lines balance and posting is switched on. The form is locked while a request runs. */

import { useEffect, useMemo, useState, useRef } from 'react';
import Link from 'next/link';
import { GlassButton, GlassInput, GlassTextarea, GlassField, GlassCard, GlassBadge, toast } from '@/components/glass';
import AccountPicker from '@/components/AccountPicker';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { KINDS, CONTROL_LABELS } from '@/lib/vouchers';
import { journalPayload, journalTotals, emptyJournalLine, formSessionKey, forgetFormSessionKey, fromH, nextStepAfterSave } from '@/lib/voucherEditorPayload';
import { voucherRequest, errorText, money, today } from '@/lib/voucherClient';
import { newIdempotencyKey } from '@/lib/documentActions';

const sessionStore = () => { try { return typeof window !== 'undefined' ? window.sessionStorage : null; } catch (_) { return null; } };

export default function JournalEditor() {
  const cfg = KINDS.journal;
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(cfg.module);
  /* False once this editor is gone: a save that answers after the user left must not navigate away from the page
     they are on now (and lose what they typed there). */
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const [form, setForm] = useState({ voucher_date: today(), reference: '', notes: '' });
  const [lines, setLines] = useState([emptyJournalLine(), emptyJournalLine()]);
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [options, setOptions] = useState(null);
  const [caps, setCaps] = useState(null);
  const [saving, setSaving] = useState('');
  const [problem, setProblem] = useState(null);
  const keyName = 'voucher-new:journal';
  const [idemKey] = useState(() => formSessionKey(sessionStore(), keyName, newIdempotencyKey));
  const set = patch => setForm(f => ({ ...f, ...patch }));
  const updateLine = (i, patch) => setLines(ls => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('edit');
    voucherRequest(`${cfg.api}?pageSize=25`).then(b => setCaps(b.capabilities || {})).catch(e => setCaps({ error: e }));
    voucherRequest(`${cfg.api}/account-options`).then(setOptions).catch(e => setOptions({ error: e, accounts: [] }));
    if (!id) return;
    setLoading(true);
    voucherRequest(`${cfg.api}/${encodeURIComponent(id)}`).then(doc => {
      const v = doc.voucher;
      if (v.status !== 'Draft') {
        const e = new Error('Only a draft can be changed. A posted journal entry is corrected by reversing it.');
        e.ar = 'يمكن تعديل المسودة فقط. القيد المرحّل يُصحَّح بعكسه.';
        throw e;
      }
      setForm({ voucher_date: String(v.voucher_date || '').slice(0, 10), reference: v.reference || '', notes: v.notes || '' });
      const rows = (doc.lines || []).filter(l => l.line_type === 'account');
      if (rows.length) setLines(rows.map(l => ({ account_id: l.account_id, description: l.description || '', debit: Number(l.debit) ? String(l.debit) : '', credit: Number(l.credit) ? String(l.credit) : '' })));
      setEditing({ id: v.id, version: v.version });
    }).catch(setLoadError).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* Control accounts carry their key: shown in the name so the user knows posting to them needs Manage. */
  const accounts = useMemo(() => ((options && options.accounts) || []).map(a => (a.control_key && CONTROL_LABELS[a.control_key]
    ? { ...a, name: `${a.name} (control: ${CONTROL_LABELS[a.control_key][0]})`, name_ar: `${a.name_ar || a.name} (حساب مراقبة: ${CONTROL_LABELS[a.control_key][1]})` }
    : a)), [options]);
  const usesControl = lines.some(l => accounts.some(a => a.id === l.account_id && a.control_key));
  const totals = journalTotals(lines);
  const canSave = editing ? !!perm.edit : !!perm.add;
  const canPost = !!(caps && !caps.error && caps.postingEnabled) && !!perm.post && !!(totals && totals.balanced);

  async function save(thenPost) {
    setProblem(null);
    let payload;
    try { payload = journalPayload(form, lines); }
    catch (e) { setProblem(e); toast(errorText(e, lang), 'error'); return; }
    if (thenPost && !window.confirm(L('Post this journal entry? It gets its number, posts to the ledger and can no longer be changed, only reversed.', 'ترحيل هذا القيد؟ سيُخصَّص له رقم ويُرحَّل إلى الدفاتر ولا يمكن تعديله بعد ذلك، بل عكسه فقط.'))) return;
    setSaving(thenPost ? 'post' : 'draft');
    try {
      const doc = editing
        ? await voucherRequest(`${cfg.api}/${editing.id}`, 'PATCH', { ...payload, expected_version: editing.version })
        : await voucherRequest(cfg.api, 'POST', payload, idemKey);
      const v = doc.voucher;
      if (!editing) forgetFormSessionKey(sessionStore(), keyName);
      if (doc.replayed) toast(L('This journal entry was already saved from this form; opening it for review. It was not posted.', 'سبق حفظ هذا القيد من هذا النموذج؛ تُفتح المسودة للمراجعة ولم تُرحَّل.'), 'neutral');
      setEditing({ id: v.id, version: v.version });
      if (nextStepAfterSave(doc, thenPost) === 'post') {
        await voucherRequest(`${cfg.api}/${v.id}/post`, 'POST', { expected_version: v.version });
        toast(L('Posted.', 'تم الترحيل.'), 'success');
      } else if (!doc.replayed) {
        toast(L('Draft saved.', 'تم حفظ المسودة.'), 'success');
      }
      if (alive.current) window.location.assign(`${cfg.page}/${v.id}`);
    } catch (e) {
      setProblem(e);
      toast(errorText(e, lang), 'error');
      setSaving('');
    }
  }

  if (loadError) {
    return (
      <div className="space-y-4">
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]" role="alert">{errorText(loadError, lang)}</p></GlassCard>
        <Link href={cfg.page} className="text-sm text-[color:var(--pr)] underline">{L('Back to the list', 'العودة إلى القائمة')}</Link>
      </div>
    );
  }
  const heading = 'text-xs font-semibold uppercase tracking-wide text-[color:var(--tx-3)] mb-3';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <Link href={cfg.page} className="text-xs text-[color:var(--tx-3)] hover:underline">‹ {L(cfg.plural.en, cfg.plural.ar)}</Link>
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{editing ? L('Edit draft journal entry', 'تعديل مسودة قيد') : L('New journal entry', 'قيد يومية جديد')}</h1>
        </div>
        <GlassBadge tone="neutral">{L('Draft', 'مسودة')}</GlassBadge>
      </div>
      {caps && caps.error && caps.error.code === 'NOT_INSTALLED' && <GlassCard pad><p className="text-sm" role="alert">{errorText(caps.error, lang)}</p></GlassCard>}
      {caps && !caps.error && !caps.postingEnabled && (
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]">{L('Posting vouchers is switched off: this journal entry can be saved as a draft, which moves nothing in the books.', 'ترحيل السندات متوقف: يمكن حفظ هذا القيد كمسودة لا تحرّك شيئاً في الدفاتر.')}</p></GlassCard>
      )}
      {loading ? <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]" role="status">{L('Loading the draft…', 'جارٍ تحميل المسودة…')}</p></GlassCard> : (
        /* Every control is disabled while a save or post runs. */
        <fieldset disabled={!!saving} aria-busy={!!saving} className="m-0 min-w-0 border-0 p-0">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
            <div className="lg:col-span-2 space-y-4 min-w-0">
              <GlassCard pad>
                <h2 className={heading}>{L('Journal entry', 'القيد')}</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <GlassField label={L('Date', 'التاريخ')} required><GlassInput type="date" value={form.voucher_date} onChange={e => set({ voucher_date: e.target.value })} /></GlassField>
                  <GlassField label={L('Reference', 'المرجع')}><GlassInput maxLength={120} value={form.reference} onChange={e => set({ reference: e.target.value })} /></GlassField>
                  <GlassField label={L('Explanation', 'الشرح')} className="sm:col-span-2"><GlassTextarea rows={2} maxLength={2000} value={form.notes} onChange={e => set({ notes: e.target.value })} /></GlassField>
                </div>
              </GlassCard>
              <GlassCard pad>
                <h2 className={heading}>{L('Lines', 'الأسطر')}</h2>
                {options && options.error && <p className="mb-2 text-xs" role="alert">{errorText(options.error, lang)}</p>}
                <div className="space-y-3">
                  {lines.map((line, i) => (
                    <div key={i} className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-start rounded-lg border border-[color:var(--bd)] p-2">
                      <div className="col-span-2 sm:col-span-4"><AccountPicker lang={lang} accounts={accounts} value={line.account_id} onChange={id => updateLine(i, { account_id: id })} label={L(`Account of line ${i + 1}`, `حساب السطر ${i + 1}`)} /></div>
                      <div className="col-span-2 sm:col-span-3"><GlassInput value={line.description} maxLength={300} placeholder={L('Description', 'الوصف')} aria-label={L(`Description of line ${i + 1}`, `وصف السطر ${i + 1}`)} onChange={e => updateLine(i, { description: e.target.value })} /></div>
                      <div className="sm:col-span-2"><GlassInput dir="ltr" inputMode="decimal" className="text-end" placeholder={L('Debit', 'مدين')} value={line.debit} aria-label={L(`Debit of line ${i + 1}`, `مدين السطر ${i + 1}`)} onChange={e => updateLine(i, { debit: e.target.value })} /></div>
                      <div className="sm:col-span-2"><GlassInput dir="ltr" inputMode="decimal" className="text-end" placeholder={L('Credit', 'دائن')} value={line.credit} aria-label={L(`Credit of line ${i + 1}`, `دائن السطر ${i + 1}`)} onChange={e => updateLine(i, { credit: e.target.value })} /></div>
                      <div className="col-span-2 sm:col-span-1 flex sm:justify-end">
                        <GlassButton variant="secondary" size="sm" disabled={lines.length <= 2} onClick={() => setLines(ls => ls.filter((_, idx) => idx !== i))} aria-label={L(`Remove line ${i + 1}`, `حذف السطر ${i + 1}`)}>×</GlassButton>
                      </div>
                    </div>
                  ))}
                  <GlassButton variant="secondary" size="sm" onClick={() => setLines(ls => [...ls, emptyJournalLine()])}>{L('Add line', 'إضافة سطر')}</GlassButton>
                </div>
              </GlassCard>
            </div>
            <div className="space-y-4 lg:sticky lg:top-4">
              <GlassCard pad>
                <h2 className={heading}>{L('Totals', 'الإجماليات')}</h2>
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Total debit', 'إجمالي المدين')}</dt><dd dir="ltr" className="tabular-nums">{totals ? money(fromH(totals.debit)) : '—'}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Total credit', 'إجمالي الدائن')}</dt><dd dir="ltr" className="tabular-nums">{totals ? money(fromH(totals.credit)) : '—'}</dd></div>
                  <div className="flex justify-between gap-3 border-t border-[color:var(--bd)] pt-2"><dt className="text-[color:var(--tx-3)]">{L('Difference', 'الفرق')}</dt><dd dir="ltr" className="tabular-nums font-semibold">{totals ? money(fromH(Math.abs(totals.debit - totals.credit))) : '—'}</dd></div>
                </dl>
                {totals && !totals.balanced && <p className="mt-2 text-xs text-[#c2362f]" role="status">{totals.count < 2 ? L('Add at least two lines.', 'أضف سطرين على الأقل.') : L('Debit and credit differ: the draft can be saved, but not posted.', 'المدين والدائن مختلفان: يمكن حفظ المسودة لكن لا يمكن ترحيلها.')}</p>}
                {!totals && <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('Totals appear once every started line has an account and either a debit or a credit.', 'تظهر الإجماليات عندما يكون لكل سطر بدأته حساب ومدين أو دائن.')}</p>}
                {usesControl && <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('This entry uses a control account (VAT or inventory). Posting it needs Manage on Journal Entries.', 'يستخدم هذا القيد حساب مراقبة (ضريبة أو مخزون). ترحيله يحتاج صلاحية الإدارة على قيود اليومية.')}</p>}
              </GlassCard>
              {problem && <GlassCard pad><p className="text-sm text-[#c2362f]" role="alert">{errorText(problem, lang)}</p></GlassCard>}
              <GlassCard pad>
                <div className="flex flex-col gap-2">
                  <GlassButton block variant={canPost ? 'secondary' : 'primary'} loading={saving === 'draft'} disabled={!!saving || !canSave} onClick={() => save(false)}>{L('Save draft', 'حفظ كمسودة')}</GlassButton>
                  {canPost && <GlassButton block loading={saving === 'post'} disabled={!!saving || !canSave} onClick={() => save(true)}>{L('Save and post', 'حفظ وترحيل')}</GlassButton>}
                  {perm.loaded && !canSave && <p className="text-xs text-[color:var(--tx-3)]">{L('Your role does not allow this.', 'صلاحيتك لا تسمح بذلك.')}</p>}
                  <Link href={editing ? `${cfg.page}/${editing.id}` : cfg.page} className="text-center text-sm text-[color:var(--tx-3)] hover:underline py-2">{L('Cancel', 'إلغاء')}</Link>
                </div>
              </GlassCard>
            </div>
          </div>
        </fieldset>
      )}
    </div>
  );
}

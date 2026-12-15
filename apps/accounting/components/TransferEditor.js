'use client';

/* Full-page editor of a transfer between two cash or bank accounts (create, or change a draft with ?edit=<id>). No
   popups. It writes through /api/banking/transfers; numbering, posting rules and idempotency stay in the database
   functions (supabase/acc-schema-v25-vouchers-journals.sql). Posting debits the account money went to and credits the
   one it left; nothing else moves. While posting is switched off the page says so and offers Save draft only. The
   form is locked while a request runs. */

import { useEffect, useState, useRef } from 'react';
import Link from 'next/link';
import { GlassButton, GlassInput, GlassTextarea, GlassField, GlassCard, GlassBadge, GlassSelect, toast } from '@/components/glass';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { KINDS } from '@/lib/vouchers';
import { transferPayload, formSessionKey, forgetFormSessionKey, toH, nextStepAfterSave } from '@/lib/voucherEditorPayload';
import { voucherRequest, errorText, money, today } from '@/lib/voucherClient';
import { newIdempotencyKey } from '@/lib/documentActions';

const sessionStore = () => { try { return typeof window !== 'undefined' ? window.sessionStorage : null; } catch (_) { return null; } };

export default function TransferEditor() {
  const cfg = KINDS.transfer;
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(cfg.module);
  /* False once this editor is gone: a save that answers after the user left must not navigate away from the page
     they are on now (and lose what they typed there). */
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const [form, setForm] = useState({ voucher_date: today(), amount: '', money_account_id: '', to_money_account_id: '', reference: '', notes: '' });
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [options, setOptions] = useState(null);
  const [caps, setCaps] = useState(null);
  const [saving, setSaving] = useState('');
  const [problem, setProblem] = useState(null);
  const keyName = 'voucher-new:transfer';
  const [idemKey] = useState(() => formSessionKey(sessionStore(), keyName, newIdempotencyKey));
  const set = patch => setForm(f => ({ ...f, ...patch }));

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('edit');
    voucherRequest(`${cfg.api}?pageSize=25`).then(b => setCaps(b.capabilities || {})).catch(e => setCaps({ error: e }));
    voucherRequest(`${cfg.api}/account-options`).then(setOptions).catch(e => setOptions({ error: e, money_accounts: [] }));
    if (!id) return;
    setLoading(true);
    voucherRequest(`${cfg.api}/${encodeURIComponent(id)}`).then(doc => {
      const v = doc.voucher;
      if (v.status !== 'Draft') {
        const e = new Error('Only a draft can be changed. A posted transfer is corrected by reversing it.');
        e.ar = 'يمكن تعديل المسودة فقط. التحويل المرحّل يُصحَّح بعكسه.';
        throw e;
      }
      setForm({ voucher_date: String(v.voucher_date || '').slice(0, 10), amount: String(v.amount ?? ''), money_account_id: v.money_account_id || '',
        to_money_account_id: v.to_money_account_id || '', reference: v.reference || '', notes: v.notes || '' });
      setEditing({ id: v.id, version: v.version });
    }).catch(setLoadError).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const canSave = editing ? !!perm.edit : !!perm.add;
  const canPost = !!(caps && !caps.error && caps.postingEnabled) && !!perm.post;
  const accounts = (options && options.money_accounts) || [];
  const label = m => `${(lang === 'ar' && m.name_ar) || m.name}${m.account_code ? ` (${m.account_code})` : ''} · ${m.kind === 'bank' ? L('Bank', 'بنك') : L('Cash', 'نقدية')}`;

  async function save(thenPost) {
    setProblem(null);
    let payload;
    try { payload = transferPayload(form); }
    catch (e) { setProblem(e); toast(errorText(e, lang), 'error'); return; }
    if (thenPost && !window.confirm(L('Post this transfer? It gets its number, posts to the ledger and can no longer be changed, only reversed.', 'ترحيل هذا التحويل؟ سيُخصَّص له رقم ويُرحَّل إلى الدفاتر ولا يمكن تعديله بعد ذلك، بل عكسه فقط.'))) return;
    setSaving(thenPost ? 'post' : 'draft');
    try {
      const doc = editing
        ? await voucherRequest(`${cfg.api}/${editing.id}`, 'PATCH', { ...payload, expected_version: editing.version })
        : await voucherRequest(cfg.api, 'POST', payload, idemKey);
      const v = doc.voucher;
      if (!editing) forgetFormSessionKey(sessionStore(), keyName);
      if (doc.replayed) toast(L('This transfer was already saved from this form; opening it for review. It was not posted.', 'سبق حفظ هذا التحويل من هذا النموذج؛ تُفتح المسودة للمراجعة ولم تُرحَّل.'), 'neutral');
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
  const same = form.money_account_id && form.money_account_id === form.to_money_account_id;
  const heading = 'text-xs font-semibold uppercase tracking-wide text-[color:var(--tx-3)] mb-3';

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <Link href={cfg.page} className="text-xs text-[color:var(--tx-3)] hover:underline">‹ {L(cfg.plural.en, cfg.plural.ar)}</Link>
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{editing ? L('Edit draft transfer', 'تعديل مسودة تحويل') : L('New transfer', 'تحويل جديد')}</h1>
        </div>
        <GlassBadge tone="neutral">{L('Draft', 'مسودة')}</GlassBadge>
      </div>
      {caps && caps.error && caps.error.code === 'NOT_INSTALLED' && <GlassCard pad><p className="text-sm" role="alert">{errorText(caps.error, lang)}</p></GlassCard>}
      {caps && !caps.error && !caps.postingEnabled && (
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]">{L('Posting vouchers is switched off: this transfer can be saved as a draft, which moves no money in the books.', 'ترحيل السندات متوقف: يمكن حفظ هذا التحويل كمسودة لا تحرّك أي مبلغ في الدفاتر.')}</p></GlassCard>
      )}
      {loading ? <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]" role="status">{L('Loading the draft…', 'جارٍ تحميل المسودة…')}</p></GlassCard> : (
        /* Every control is disabled while a save or post runs. */
        <fieldset disabled={!!saving} aria-busy={!!saving} className="m-0 min-w-0 border-0 p-0">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
            <GlassCard pad className="lg:col-span-2 min-w-0">
              <h2 className={heading}>{L('Transfer', 'التحويل')}</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <GlassField label={L('From (money leaves)', 'من (يخرج المبلغ)')} required>
                  <GlassSelect value={form.money_account_id} onChange={e => set({ money_account_id: e.target.value })}>
                    <option value="">{L('Choose…', 'اختر…')}</option>
                    {accounts.map(m => <option key={m.id} value={m.id}>{label(m)}</option>)}
                  </GlassSelect>
                </GlassField>
                <GlassField label={L('To (money arrives)', 'إلى (يصل المبلغ)')} required>
                  <GlassSelect value={form.to_money_account_id} onChange={e => set({ to_money_account_id: e.target.value })} aria-invalid={same || undefined}>
                    <option value="">{L('Choose…', 'اختر…')}</option>
                    {accounts.map(m => <option key={m.id} value={m.id}>{label(m)}</option>)}
                  </GlassSelect>
                  {same && <span className="mt-1 block text-xs text-[#c2362f]" role="alert">{L('Choose two different accounts.', 'اختر حسابين مختلفين.')}</span>}
                </GlassField>
                {options && !options.error && accounts.length < 2 && (
                  <p className="sm:col-span-2 text-xs text-[color:var(--tx-3)]">{L('A transfer needs two active cash or bank accounts. They are set up on the Cash & bank page.', 'يحتاج التحويل إلى حسابين نشطين للنقدية أو البنك. يُعدّان في صفحة النقدية والبنوك.')}</p>
                )}
                {options && options.error && <p className="sm:col-span-2 text-xs" role="alert">{errorText(options.error, lang)}</p>}
                <GlassField label={L('Amount (SAR)', 'المبلغ (ريال)')} required>
                  <GlassInput dir="ltr" inputMode="decimal" placeholder="0.00" value={form.amount} onChange={e => set({ amount: e.target.value })} />
                </GlassField>
                <GlassField label={L('Date', 'التاريخ')} required>
                  <GlassInput type="date" value={form.voucher_date} onChange={e => set({ voucher_date: e.target.value })} />
                </GlassField>
                <GlassField label={L('Reference (deposit slip, transfer number)', 'المرجع (إيصال إيداع، رقم تحويل)')} className="sm:col-span-2">
                  <GlassInput maxLength={120} value={form.reference} onChange={e => set({ reference: e.target.value })} />
                </GlassField>
                <GlassField label={L('Notes', 'ملاحظات')} className="sm:col-span-2">
                  <GlassTextarea rows={2} maxLength={2000} value={form.notes} onChange={e => set({ notes: e.target.value })} />
                </GlassField>
              </div>
            </GlassCard>
            <div className="space-y-4">
              <GlassCard pad>
                <p className="text-sm text-[color:var(--tx-3)]">{L('Amount', 'المبلغ')}</p>
                <p className="text-xl font-semibold tabular-nums" dir="ltr">{toH(form.amount) === null ? '—' : money(form.amount)}</p>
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

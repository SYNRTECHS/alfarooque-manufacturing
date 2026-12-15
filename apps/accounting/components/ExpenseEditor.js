'use client';

/* Full-page editor of an expense (create, or change a draft with ?edit=<id>). No popups. It writes through
   /api/expenses; numbering, posting rules, the tax of each line and idempotency stay in the database functions
   (supabase/acc-schema-v25-vouchers-journals.sql acc_save_voucher / acc_post_voucher).

   One line per expense account (or asset account for a prepayment or a small asset), each with its net amount and an
   optional tax code. The VAT shown is a preview computed exactly as the database computes it; the database computes it
   again when the draft is saved and that figure is the one posted. Input VAT can be posted only with the supplier's
   name, VAT number and tax-invoice number (v25 refuses it otherwise); the page says so before posting is tried.
   While posting is switched off (production today) the page says so and offers Save draft only. The form is locked
   while a request runs. */

import { useEffect, useState, useRef } from 'react';
import Link from 'next/link';
import { GlassButton, GlassInput, GlassTextarea, GlassField, GlassCard, GlassBadge, GlassSelect, toast } from '@/components/glass';
import PartyPicker from '@/components/PartyPicker';
import AccountPicker from '@/components/AccountPicker';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { KINDS } from '@/lib/vouchers';
import { expensePayload, expenseTotals, emptyExpenseLine, partyChange, formSessionKey, forgetFormSessionKey, fromH, nextStepAfterSave } from '@/lib/voucherEditorPayload';
import { voucherRequest, errorText, money, today } from '@/lib/voucherClient';
import { newIdempotencyKey } from '@/lib/documentActions';

const sessionStore = () => { try { return typeof window !== 'undefined' ? window.sessionStorage : null; } catch (_) { return null; } };

export default function ExpenseEditor() {
  const cfg = KINDS.expense;
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const perm = useModulePermission(cfg.module);
  /* False once this editor is gone: a save that answers after the user left must not navigate away from the page
     they are on now (and lose what they typed there). */
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const [form, setForm] = useState({ voucher_date: today(), money_account_id: '', party_name: '', party_vat_number: '', supplier_invoice_number: '', reference: '', notes: '' });
  const [lines, setLines] = useState([emptyExpenseLine()]);
  const [editing, setEditing] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [options, setOptions] = useState(null);
  const [caps, setCaps] = useState(null);
  const [saving, setSaving] = useState('');
  const [problem, setProblem] = useState(null);
  const keyName = 'voucher-new:expense';
  const [idemKey] = useState(() => formSessionKey(sessionStore(), keyName, newIdempotencyKey));

  const set = patch => setForm(f => ({ ...f, ...patch }));
  const updateLine = (i, patch) => setLines(ls => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('edit');
    voucherRequest(`${cfg.api}?pageSize=25`).then(b => setCaps(b.capabilities || {})).catch(e => setCaps({ error: e }));
    voucherRequest(`${cfg.api}/account-options`).then(setOptions).catch(e => setOptions({ error: e, money_accounts: [], accounts: [], tax_codes: [] }));
    if (!id) return;
    setLoading(true);
    voucherRequest(`${cfg.api}/${encodeURIComponent(id)}`).then(doc => {
      const v = doc.voucher;
      if (v.status !== 'Draft') {
        const e = new Error('Only a draft can be changed. A posted expense is corrected by reversing it.');
        e.ar = 'يمكن تعديل المسودة فقط. المصروف المرحّل يُصحَّح بعكسه.';
        throw e;
      }
      setForm({
        voucher_date: String(v.voucher_date || '').slice(0, 10), money_account_id: v.money_account_id || '', party_name: v.party_name || '',
        party_vat_number: v.party_vat_number || '', supplier_invoice_number: v.supplier_invoice_number || '', reference: v.reference || '', notes: v.notes || '',
      });
      const rows = (doc.lines || []).filter(l => l.line_type === 'account');
      if (rows.length) setLines(rows.map(l => ({ account_id: l.account_id, description: l.description || '', amount: String(l.debit), tax_code_id: l.tax_code_id || '' })));
      setEditing({ id: v.id, version: v.version });
    }).catch(setLoadError).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const taxCodes = (options && options.tax_codes) || [];
  const totals = expenseTotals(lines, taxCodes);
  const needsSupplier = !!(totals && totals.tax > 0) && (!form.party_name.trim() || !form.party_vat_number.trim() || !form.supplier_invoice_number.trim());
  const canSave = editing ? !!perm.edit : !!perm.add;
  const postingOn = !!(caps && !caps.error && caps.postingEnabled);
  const canPost = postingOn && !!perm.post;
  const moneyAccounts = (options && options.money_accounts) || [];

  async function save(thenPost) {
    setProblem(null);
    let payload;
    try { payload = expensePayload(form, lines); }
    catch (e) { setProblem(e); toast(errorText(e, lang), 'error'); return; }
    if (thenPost && needsSupplier) {
      setProblem({ message: 'Input VAT needs the supplier name, VAT number and invoice number.', ar: 'ضريبة المدخلات تحتاج اسم المورد ورقمه الضريبي ورقم فاتورته.' });
      return;
    }
    if (thenPost && !window.confirm(L('Post this expense? It gets its number, posts to the ledger and can no longer be changed, only reversed.', 'ترحيل هذا المصروف؟ سيُخصَّص له رقم ويُرحَّل إلى الدفاتر ولا يمكن تعديله بعد ذلك، بل عكسه فقط.'))) return;
    setSaving(thenPost ? 'post' : 'draft');
    try {
      const doc = editing
        ? await voucherRequest(`${cfg.api}/${editing.id}`, 'PATCH', { ...payload, expected_version: editing.version })
        : await voucherRequest(cfg.api, 'POST', payload, idemKey);
      const v = doc.voucher;
      if (!editing) forgetFormSessionKey(sessionStore(), keyName);
      if (doc.replayed) toast(L('This expense was already saved from this form; opening it for review. It was not posted.', 'سبق حفظ هذا المصروف من هذا النموذج؛ تُفتح المسودة للمراجعة ولم تُرحَّل.'), 'neutral');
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

  const heading = 'text-xs font-semibold uppercase tracking-wide text-[color:var(--tx-3)] mb-3';
  if (loadError) {
    return (
      <div className="space-y-4">
        <GlassCard pad><p className="text-sm text-[color:var(--tx)]" role="alert">{errorText(loadError, lang)}</p></GlassCard>
        <Link href={cfg.page} className="text-sm text-[color:var(--pr)] underline">{L('Back to the list', 'العودة إلى القائمة')}</Link>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <Link href={cfg.page} className="text-xs text-[color:var(--tx-3)] hover:underline">‹ {L(cfg.plural.en, cfg.plural.ar)}</Link>
          <h1 className="text-2xl font-bold text-[color:var(--tx)]">{editing ? L('Edit draft expense', 'تعديل مسودة مصروف') : L('New expense', 'مصروف جديد')}</h1>
        </div>
        <GlassBadge tone="neutral">{L('Draft', 'مسودة')}</GlassBadge>
      </div>

      {caps && caps.error && caps.error.code === 'NOT_INSTALLED' && <GlassCard pad><p className="text-sm" role="alert">{errorText(caps.error, lang)}</p></GlassCard>}
      {caps && !caps.error && !caps.postingEnabled && (
        <GlassCard pad>
          <p className="text-sm font-medium text-[color:var(--tx)]">{L('Posting vouchers is switched off.', 'ترحيل السندات متوقف.')}</p>
          <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('You can save this expense as a draft. It moves no money in the books and gets no number until posting is switched on and the draft is posted.', 'يمكنك حفظ هذا المصروف كمسودة. لا يحرّك أي مبلغ في الدفاتر ولا يأخذ رقماً حتى يُفعَّل الترحيل ويُرحَّل.')}</p>
        </GlassCard>
      )}

      {loading ? <GlassCard pad><p className="text-sm text-[color:var(--tx-3)]" role="status">{L('Loading the draft…', 'جارٍ تحميل المسودة…')}</p></GlassCard> : (
        /* Every control is disabled while a save or post runs, so nothing typed meanwhile is lost on navigation. */
        <fieldset disabled={!!saving} aria-busy={!!saving} className="m-0 min-w-0 border-0 p-0">
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
            <div className="lg:col-span-2 space-y-4 min-w-0">
              <GlassCard pad>
                <h2 className={heading}>{L('Expense', 'المصروف')}</h2>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <GlassField label={L('Date', 'التاريخ')} required>
                    <GlassInput type="date" value={form.voucher_date} onChange={e => set({ voucher_date: e.target.value })} />
                  </GlassField>
                  <GlassField label={L('Paid from (cash or bank)', 'صُرف من (نقدية أو بنك)')} required>
                    <GlassSelect value={form.money_account_id} onChange={e => set({ money_account_id: e.target.value })}>
                      <option value="">{L('Choose…', 'اختر…')}</option>
                      {moneyAccounts.map(m => <option key={m.id} value={m.id}>{(lang === 'ar' && m.name_ar) || m.name}{m.account_code ? ` (${m.account_code})` : ''} · {m.kind === 'bank' ? L('Bank', 'بنك') : L('Cash', 'نقدية')}</option>)}
                    </GlassSelect>
                    {options && !options.error && moneyAccounts.length === 0 && <span className="mt-1 block text-xs text-[color:var(--tx-3)]">{L('No cash or bank account is set up yet (Accounting setup → Cash & bank). A draft can be saved without one.', 'لا يوجد حساب نقدية أو بنك بعد (إعداد المحاسبة ← النقدية والبنوك). يمكن حفظ المسودة دونه.')}</span>}
                    {options && options.error && <span className="mt-1 block text-xs" role="alert">{errorText(options.error, lang)}</span>}
                  </GlassField>
                  <GlassField label={L('Supplier (required for input VAT)', 'المورد (مطلوب لضريبة المدخلات)')} className="sm:col-span-2">
                    <PartyPicker master={cfg.master} lang={lang} value={form.party_name} placeholder={L('Search the supplier list or type a name', 'ابحث في قائمة الموردين أو اكتب اسماً')}
                      onChange={(name, p) => setForm(f => ({ ...f, ...partyChange(f, name, p) }))} />
                  </GlassField>
                  <GlassField label={L('Supplier VAT number', 'الرقم الضريبي للمورد')}>
                    <GlassInput dir="ltr" inputMode="numeric" maxLength={30} value={form.party_vat_number} onChange={e => set({ party_vat_number: e.target.value })} />
                  </GlassField>
                  <GlassField label={L('Supplier tax invoice number', 'رقم الفاتورة الضريبية للمورد')}>
                    <GlassInput dir="ltr" maxLength={60} value={form.supplier_invoice_number} onChange={e => set({ supplier_invoice_number: e.target.value })} />
                  </GlassField>
                  <GlassField label={L('Reference (cheque, transfer number)', 'المرجع (شيك، رقم تحويل)')}>
                    <GlassInput maxLength={120} value={form.reference} onChange={e => set({ reference: e.target.value })} />
                  </GlassField>
                  <GlassField label={L('Notes', 'ملاحظات')} className="sm:col-span-2">
                    <GlassTextarea rows={2} maxLength={2000} value={form.notes} onChange={e => set({ notes: e.target.value })} />
                  </GlassField>
                </div>
              </GlassCard>

              <GlassCard pad>
                <h2 className={heading}>{L('Expense lines', 'أسطر المصروف')}</h2>
                <div className="space-y-3">
                  {lines.map((line, i) => (
                    <div key={i} className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-start rounded-lg border border-[color:var(--bd)] p-2">
                      <div className="sm:col-span-4"><AccountPicker lang={lang} accounts={(options && options.accounts) || []} value={line.account_id} onChange={id => updateLine(i, { account_id: id })} label={L(`Account of line ${i + 1}`, `حساب السطر ${i + 1}`)} /></div>
                      <div className="sm:col-span-3"><GlassInput value={line.description} maxLength={300} placeholder={L('Description', 'الوصف')} aria-label={L(`Description of line ${i + 1}`, `وصف السطر ${i + 1}`)} onChange={e => updateLine(i, { description: e.target.value })} /></div>
                      <div className="sm:col-span-2"><GlassInput dir="ltr" inputMode="decimal" className="text-end" placeholder={L('Net', 'الصافي')} value={line.amount} aria-label={L(`Net amount of line ${i + 1}`, `المبلغ الصافي للسطر ${i + 1}`)} onChange={e => updateLine(i, { amount: e.target.value })} /></div>
                      <div className="sm:col-span-2">
                        <GlassSelect value={line.tax_code_id} aria-label={L(`Tax code of line ${i + 1}`, `رمز ضريبة السطر ${i + 1}`)} onChange={e => updateLine(i, { tax_code_id: e.target.value })}>
                          <option value="">{L('No VAT', 'بلا ضريبة')}</option>
                          {taxCodes.map(t => <option key={t.id} value={t.id}>{t.code} · {Number(t.rate_pct).toLocaleString('en-US', { maximumFractionDigits: 4 })}%</option>)}
                        </GlassSelect>
                      </div>
                      <div className="sm:col-span-1 flex sm:justify-end">
                        <GlassButton variant="secondary" size="sm" disabled={lines.length === 1} onClick={() => setLines(ls => ls.filter((_, idx) => idx !== i))} aria-label={L(`Remove line ${i + 1}`, `حذف السطر ${i + 1}`)}>×</GlassButton>
                      </div>
                    </div>
                  ))}
                  <GlassButton variant="secondary" size="sm" onClick={() => setLines(ls => [...ls, emptyExpenseLine()])}>{L('Add line', 'إضافة سطر')}</GlassButton>
                </div>
              </GlassCard>
            </div>

            <div className="space-y-4 lg:sticky lg:top-4">
              <GlassCard pad>
                <h2 className={heading}>{L('Totals', 'الإجماليات')}</h2>
                <dl className="space-y-2 text-sm">
                  <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Net', 'الصافي')}</dt><dd dir="ltr" className="tabular-nums">{totals ? money(fromH(totals.net)) : '—'}</dd></div>
                  <div className="flex justify-between gap-3"><dt className="text-[color:var(--tx-3)]">{L('Input VAT', 'ضريبة المدخلات')}</dt><dd dir="ltr" className="tabular-nums">{totals ? money(fromH(totals.tax)) : '—'}</dd></div>
                  <div className="flex justify-between gap-3 border-t border-[color:var(--bd)] pt-2"><dt className="text-[color:var(--tx-3)]">{L('Paid (SAR)', 'المدفوع (ريال)')}</dt><dd dir="ltr" className="tabular-nums font-semibold">{totals ? money(fromH(totals.total)) : '—'}</dd></div>
                </dl>
                {!totals && <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('Totals appear once every started line has an account and a valid amount.', 'تظهر الإجماليات عندما يكون لكل سطر بدأته حساب ومبلغ صحيح.')}</p>}
                {needsSupplier && <p className="mt-2 text-xs text-[#c2362f]" role="alert">{L('Input VAT can be posted only with the supplier name, VAT number and invoice number. A draft can be saved without them.', 'لا تُرحَّل ضريبة المدخلات إلا مع اسم المورد ورقمه الضريبي ورقم فاتورته. يمكن حفظ المسودة دونها.')}</p>}
              </GlassCard>
              {problem && <GlassCard pad><p className="text-sm text-[#c2362f]" role="alert">{errorText(problem, lang)}</p></GlassCard>}
              <GlassCard pad>
                <div className="flex flex-col gap-2">
                  <GlassButton block variant={canPost ? 'secondary' : 'primary'} loading={saving === 'draft'} disabled={!!saving || !canSave} onClick={() => save(false)}>{L('Save draft', 'حفظ كمسودة')}</GlassButton>
                  {canPost && <GlassButton block loading={saving === 'post'} disabled={!!saving || !canSave} onClick={() => save(true)}>{L('Save and post', 'حفظ وترحيل')}</GlassButton>}
                  {perm.loaded && !canSave && <p className="text-xs text-[color:var(--tx-3)]">{editing ? L('Your role does not allow changing expenses.', 'صلاحيتك لا تسمح بتعديل المصروفات.') : L('Your role does not allow adding expenses.', 'صلاحيتك لا تسمح بإضافة المصروفات.')}</p>}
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

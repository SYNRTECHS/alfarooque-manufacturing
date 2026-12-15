'use client';

/* Cash & bank: the cash boxes and bank accounts receipt and payment vouchers use (supabase/acc-schema-v25, acc_money_accounts).
   Each is one chart account (an asset account) and a kind. Its balance is the ledger balance of that account as of a
   day; nothing is stored here. An account is never deleted: switch it off to stop it being chosen on new vouchers.
   Once vouchers were posted through it its chart account cannot change. API: /api/banking/money-accounts (View to read,
   Manage on Account Balances to change; administrators have both). */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassField, GlassTh, GlassTd, toast } from '@/components/glass';
import { LoadState, Notice, TableWrap, money } from './shared';
import { voucherRequest, errorText } from '@/lib/voucherClient';

const API = '/api/banking/money-accounts';
const EMPTY = { name: '', name_ar: '', kind: 'bank', account_id: '' };

/* canManage: whether the add / change / switch buttons are offered (the server checks Manage again). Accounting setup is
   for administrators, who have it; the Cash & bank page passes the user's own permission. */
export default function MoneyAccountsTab({ lang, canManage = true }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [asOf, setAsOf] = useState('');
  const [form, setForm] = useState(null);           // null, or { id?, ...fields }
  const [saving, setSaving] = useState('');
  const [formError, setFormError] = useState(null);

  const load = useCallback(async () => {
    try { setData(await voucherRequest(`${API}${asOf ? `?as_of=${asOf}` : ''}`)); setError(null); }
    catch (e) { setError(e); }
  }, [asOf]);
  useEffect(() => { load(); }, [load]);

  async function save(e) {
    e.preventDefault();
    setSaving('form'); setFormError(null);
    try {
      const body = { name: form.name, name_ar: form.name_ar, kind: form.kind, account_id: form.account_id };
      if (form.id) await voucherRequest(API, 'PATCH', { id: form.id, ...body });
      else await voucherRequest(API, 'POST', body);
      toast(L('Cash or bank account saved.', 'تم حفظ حساب النقدية أو البنك.'), 'success');
      setForm(null);
      await load();
    } catch (err) { setFormError(err); }
    finally { setSaving(''); }
  }

  async function toggle(a) {
    setSaving(a.id);
    try {
      await voucherRequest(API, 'PATCH', { id: a.id, is_active: !a.is_active });
      toast(a.is_active ? L('Switched off.', 'تم التعطيل.') : L('Switched on.', 'تم التفعيل.'), 'success');
      await load();
    } catch (err) { toast(errorText(err, lang), 'error'); }
    finally { setSaving(''); }
  }

  const accounts = (data && data.accounts) || [];
  const chart = (data && data.chart_options) || [];
  const nameOf = a => (lang === 'ar' && a.name_ar) || a.name;

  if (!data && error) {
    return <Notice tone="error" action={error.code !== 'NOT_INSTALLED' && <GlassButton size="sm" variant="secondary" onClick={load}>{L('Retry', 'إعادة المحاولة')}</GlassButton>}>{errorText(error, lang)}</Notice>;
  }
  return (
    <LoadState loading={!data} error={null} lang={lang} onRetry={load}>
      {data && (
        <div className="space-y-4">
          <GlassCard pad>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Cash & bank accounts', 'حسابات النقدية والبنوك')}</h2>
                <p className="mt-1 text-xs text-[color:var(--tx-3)]">{L('Where receipt vouchers put money and payment vouchers take it from. Each is one asset account of the chart. The balance is that account\'s ledger balance on the chosen day.', 'المكان الذي تودع فيه سندات القبض المبالغ وتصرف منه سندات الصرف. كل حساب مرتبط بحساب أصول واحد في الدليل. الرصيد هو رصيد ذلك الحساب في الدفاتر في اليوم المختار.')}</p>
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <label className="block">
                  <span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{L('Balance on', 'الرصيد في')}</span>
                  <GlassInput type="date" value={asOf} onChange={e => setAsOf(e.target.value)} />
                </label>
                {!form && canManage && <GlassButton onClick={() => { setFormError(null); setForm({ ...EMPTY }); }}>{L('Add cash or bank account', 'إضافة حساب نقدية أو بنك')}</GlassButton>}
              </div>
            </div>
            <p className="mt-2 text-xs text-[color:var(--tx-3)]">{L('The cash-flow report counts an account here as cash only when it is the account mapped to the cash or bank posting key, or sits under the cash heading chosen for that report.', 'يَعُدّ تقرير التدفقات النقدية الحساب هنا نقدية فقط إذا كان هو الحساب المربوط بمفتاح ترحيل النقدية أو البنك، أو كان تحت عنوان النقدية المختار لذلك التقرير.')}</p>
          </GlassCard>

          {form && canManage && (
            <GlassCard pad>
              <form onSubmit={save} className="space-y-3">
                <h3 className="text-sm font-semibold text-[color:var(--tx)]">{form.id ? L('Change cash or bank account', 'تعديل حساب النقدية أو البنك') : L('Add cash or bank account', 'إضافة حساب نقدية أو بنك')}</h3>
                {formError && <Notice tone="error">{errorText(formError, lang)}</Notice>}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <GlassField label={L('Name', 'الاسم')} required><GlassInput maxLength={120} value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} /></GlassField>
                  <GlassField label={L('Name in Arabic', 'الاسم بالعربية')}><GlassInput dir="rtl" maxLength={120} value={form.name_ar} onChange={e => setForm(f => ({ ...f, name_ar: e.target.value }))} /></GlassField>
                  <GlassField label={L('Kind', 'النوع')} required>
                    <GlassSelect value={form.kind} onChange={e => setForm(f => ({ ...f, kind: e.target.value }))}>
                      <option value="bank">{L('Bank', 'بنك')}</option><option value="cash">{L('Cash', 'نقدية')}</option>
                    </GlassSelect>
                  </GlassField>
                  <GlassField label={L('Chart account (asset)', 'حساب الدليل (أصول)')} required>
                    <GlassSelect value={form.account_id} onChange={e => setForm(f => ({ ...f, account_id: e.target.value }))}>
                      <option value="">{L('Choose…', 'اختر…')}</option>
                      {chart.filter(a => !a.in_use || a.id === form.account_id).map(a => <option key={a.id} value={a.id}>{a.account_code} · {nameOf(a)}</option>)}
                    </GlassSelect>
                    {chart.length === 0 && <span className="mt-1 block text-xs text-[color:var(--tx-3)]">{L('No postable, active asset account yet. Add or type one in the chart of accounts.', 'لا يوجد حساب أصول نشط يقبل الترحيل بعد. أضفه أو حدّد نوعه في دليل الحسابات.')}</span>}
                  </GlassField>
                </div>
                <div className="flex flex-wrap gap-2">
                  <GlassButton type="submit" loading={saving === 'form'} disabled={!!saving || !form.name.trim() || !form.account_id}>{L('Save', 'حفظ')}</GlassButton>
                  <GlassButton variant="secondary" onClick={() => setForm(null)} disabled={!!saving}>{L('Cancel', 'إلغاء')}</GlassButton>
                </div>
              </form>
            </GlassCard>
          )}

          <GlassCard pad>
            {accounts.length === 0 ? (
              <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No cash or bank account yet. Vouchers can be saved as drafts without one, but not posted.', 'لا يوجد حساب نقدية أو بنك بعد. يمكن حفظ السندات كمسودات دونه، لكن لا يمكن ترحيلها.')}</p>
            ) : (
              <TableWrap caption={L('Cash & bank accounts', 'حسابات النقدية والبنوك')}>
                <thead><tr>
                  <GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Kind', 'النوع')}</GlassTh><GlassTh>{L('Chart account', 'حساب الدليل')}</GlassTh>
                  <GlassTh className="text-end">{L('Balance (SAR)', 'الرصيد (ريال)')}</GlassTh><GlassTh>{L('In cash flow', 'ضمن التدفقات')}</GlassTh>
                  <GlassTh>{L('Status', 'الحالة')}</GlassTh><GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
                </tr></thead>
                <tbody>
                  {accounts.map(a => (
                    <tr key={a.id}>
                      <GlassTd className="!whitespace-normal min-w-[140px]">{nameOf(a)}</GlassTd>
                      <GlassTd>{a.kind === 'bank' ? L('Bank', 'بنك') : L('Cash', 'نقدية')}</GlassTd>
                      <GlassTd className="!whitespace-normal"><span dir="ltr" className="tabular-nums">{a.account_code}</span> {(lang === 'ar' && a.account_name_ar) || a.account_name}</GlassTd>
                      <GlassTd className="text-end"><span dir="ltr" className="tabular-nums">{money(a.balance)}</span></GlassTd>
                      <GlassTd>{a.in_cash_flow ? L('Yes', 'نعم') : L('Only under the cash heading', 'فقط تحت عنوان النقدية')}</GlassTd>
                      <GlassTd>{a.is_active ? <GlassBadge tone="emerald">{L('Active', 'نشط')}</GlassBadge> : <GlassBadge tone="neutral">{L('Switched off', 'معطّل')}</GlassBadge>}</GlassTd>
                      <GlassTd>
                        {canManage && <span className="flex flex-wrap gap-2">
                          <GlassButton size="sm" variant="secondary" aria-label={L(`Change ${a.name}`, `تعديل ${nameOf(a)}`)} onClick={() => { setFormError(null); setForm({ id: a.id, name: a.name || '', name_ar: a.name_ar || '', kind: a.kind, account_id: a.account_id }); }}>{L('Change', 'تعديل')}</GlassButton>
                          <GlassButton size="sm" variant="secondary" loading={saving === a.id} disabled={!!saving} onClick={() => toggle(a)}
                            aria-label={a.is_active ? L(`Switch off ${a.name}`, `تعطيل ${nameOf(a)}`) : L(`Switch on ${a.name}`, `تفعيل ${nameOf(a)}`)}>{a.is_active ? L('Switch off', 'تعطيل') : L('Switch on', 'تفعيل')}</GlassButton>
                        </span>}
                      </GlassTd>
                    </tr>
                  ))}
                </tbody>
              </TableWrap>
            )}
            {accounts.length > 0 && <p className="mt-3 text-sm text-[color:var(--tx-2)]">{L('Total', 'الإجمالي')}: <span dir="ltr" className="tabular-nums font-semibold">{money(data.total)}</span></p>}
          </GlassCard>
        </div>
      )}
    </LoadState>
  );
}

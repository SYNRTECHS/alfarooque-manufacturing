'use client';

/* Settings -> Payment methods. How money is received or paid: cash, bank transfer, card or cheque, the cash or bank
   account it goes through, the fee and the text shown on statements. Master data only; a method posts nothing by
   itself. A method is never deleted, only made inactive. A method with no cash or bank account linked is shown as such. */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassSkeletonRows, GlassBadge, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

const API = '/api/settings/payment-methods';
const TYPES = [['cash', 'Cash', 'نقدي'], ['bank_transfer', 'Bank transfer', 'تحويل بنكي'], ['card', 'Card', 'بطاقة'], ['cheque', 'Cheque', 'شيك'], ['other', 'Other', 'أخرى']];
async function call(url, options) {
  const r = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options });
  const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : {};
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}
const send = (method, body) => call(API, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const EMPTY = { name: '', name_ar: '', method_type: 'cash', money_account_id: '', commission_pct: '0', statement_text: '', notes: '' };

export default function PaymentMethodsPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState(EMPTY);
  const [editId, setEditId] = useState('');
  const [busy, setBusy] = useState('');

  const load = useCallback(() => { setError(''); call(API).then(setData).catch(e => setError(e.message)); }, []);
  useEffect(load, [load]);
  const typeLabel = t => { const x = TYPES.find(r => r[0] === t); return x ? (lang === 'ar' ? x[2] : x[1]) : t; };
  const accLabel = a => `${a.account_code || ''} — ${(lang === 'ar' && a.name_ar) || a.name}`;

  async function submit(e) {
    e.preventDefault(); setBusy('save');
    const body = { ...form, money_account_id: form.money_account_id || null };
    try {
      if (editId) await send('PATCH', { id: editId, ...body }); else await send('POST', body);
      toast(L('Saved.', 'تم الحفظ.'), 'success'); setForm(EMPTY); setEditId(''); load();
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(''); }
  }
  async function patch(id, fields) {
    setBusy(id);
    try { await send('PATCH', { id, ...fields }); load(); } catch (err) { toast(err.message, 'error'); } finally { setBusy(''); }
  }
  const edit = x => { setEditId(x.id); setForm({ name: x.name, name_ar: x.name_ar || '', method_type: x.method_type, money_account_id: x.money_account_id || '', commission_pct: String(x.commission_pct), statement_text: x.statement_text || '', notes: x.notes || '' }); window.scrollTo({ top: 0 }); };

  const field = (label, node) => <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{label}</span>{node}</label>;
  return (
    <div className="space-y-4">
      <PageHeader title={L('Payment methods', 'طرق الدفع')}
        description={L('How money is received or paid and the cash or bank account it goes through. A method is never deleted; make it inactive instead.', 'كيف تُستلم الأموال أو تُدفع والحساب النقدي أو البنكي المرتبط. لا تُحذف الطريقة؛ اجعلها غير نشطة بدلاً من ذلك.')} />
      {data && data.unlinked > 0 && <p role="status" className="text-sm">{L(`${data.unlinked} active method(s) have no cash or bank account linked yet. Create the account in Cash & Bank, then link it here.`, `${data.unlinked} طريقة نشطة بلا حساب نقدي أو بنكي مرتبط بعد. أنشئ الحساب في النقدية والبنوك ثم اربطه هنا.`)}</p>}
      <GlassCard pad>
        <form onSubmit={submit} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
          {field(L('Name', 'الاسم'), <GlassInput value={form.name} maxLength={120} onChange={e => setForm({ ...form, name: e.target.value })} required />)}
          {field(L('Arabic name', 'الاسم بالعربية'), <GlassInput value={form.name_ar} maxLength={120} onChange={e => setForm({ ...form, name_ar: e.target.value })} />)}
          {field(L('Type', 'النوع'), <GlassSelect value={form.method_type} onChange={e => setForm({ ...form, method_type: e.target.value })}>{TYPES.map(t => <option key={t[0]} value={t[0]}>{lang === 'ar' ? t[2] : t[1]}</option>)}</GlassSelect>)}
          {field(L('Cash or bank account', 'الحساب النقدي أو البنكي'), <GlassSelect value={form.money_account_id} onChange={e => setForm({ ...form, money_account_id: e.target.value })}>
            <option value="">{L('Not linked', 'غير مرتبط')}</option>{data && data.money_accounts.map(a => <option key={a.id} value={a.id}>{accLabel(a)}</option>)}</GlassSelect>)}
          {field(L('Fee %', 'الرسوم %'), <GlassInput inputMode="decimal" dir="ltr" value={form.commission_pct} onChange={e => setForm({ ...form, commission_pct: e.target.value })} />)}
          {field(L('Text on statements', 'النص في الكشوف'), <GlassInput value={form.statement_text} maxLength={120} onChange={e => setForm({ ...form, statement_text: e.target.value })} />)}
          {field(L('Notes', 'ملاحظات'), <GlassInput value={form.notes} maxLength={500} onChange={e => setForm({ ...form, notes: e.target.value })} />)}
          <div className="flex gap-2">
            <GlassButton type="submit" loading={busy === 'save'}>{editId ? L('Save changes', 'حفظ التعديلات') : L('Add method', 'إضافة طريقة')}</GlassButton>
            {editId && <GlassButton type="button" variant="secondary" onClick={() => { setEditId(''); setForm(EMPTY); }}>{L('Cancel', 'إلغاء')}</GlassButton>}
          </div>
        </form>
      </GlassCard>
      <GlassCard>
        {error ? <p role="alert" className="p-6 text-sm">{error}</p>
          : !data ? <div className="p-4" role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={6} cols={6} /></div> : (
            <div className="overflow-x-auto"><table className="w-full text-sm">
              <thead><tr>{[L('Name', 'الاسم'), L('Type', 'النوع'), L('Posts to account', 'يُرحَّل إلى الحساب'), L('Fee %', 'الرسوم %'), L('Text on statements', 'النص في الكشوف'), L('Status', 'الحالة'), ''].map((h, i) => <th key={i} className="px-3 py-2 text-start font-semibold">{h}</th>)}</tr></thead>
              <tbody>{data.methods.map(x => (
                <tr key={x.id} className={`border-t border-[color:var(--bd)] ${x.is_active ? '' : 'opacity-60'}`}>
                  <td className="px-3 py-2">{(lang === 'ar' && x.name_ar) || x.name}{x.is_default && <GlassBadge tone="success" className="ms-2">{L('Default', 'افتراضي')}</GlassBadge>}</td>
                  <td className="px-3 py-2">{typeLabel(x.method_type)}</td>
                  <td className="px-3 py-2" dir="ltr">{x.ledger_account_code || '—'}{!x.linked && <span className="ms-2 text-xs text-[color:var(--tx-3)]">{L('not linked', 'غير مرتبط')}</span>}</td>
                  <td className="px-3 py-2 tabular-nums" dir="ltr">{x.commission_pct}</td>
                  <td className="px-3 py-2">{x.statement_text || ''}</td>
                  <td className="px-3 py-2">{x.is_active ? L('Active', 'نشطة') : L('Inactive', 'غير نشطة')}</td>
                  <td className="px-3 py-2 text-end whitespace-nowrap">
                    <GlassButton size="sm" variant="secondary" onClick={() => edit(x)}>{L('Edit', 'تعديل')}</GlassButton>{' '}
                    {x.is_active && !x.is_default && <GlassButton size="sm" variant="secondary" loading={busy === x.id} onClick={() => patch(x.id, { is_default: true })}>{L('Make default', 'جعلها افتراضية')}</GlassButton>}{' '}
                    <GlassButton size="sm" variant="secondary" loading={busy === x.id} onClick={() => patch(x.id, { is_active: !x.is_active })}>{x.is_active ? L('Deactivate', 'إيقاف') : L('Activate', 'تفعيل')}</GlassButton>
                  </td>
                </tr>))}</tbody>
            </table></div>)}
      </GlassCard>
    </div>
  );
}

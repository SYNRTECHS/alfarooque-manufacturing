'use client';

/* Settings -> Print templates. Optional text for printed documents. Everything starts empty: a document prints as before
   until something is set here. The voucher text and the payment method line apply to receipt, payment and expense
   vouchers now. The invoice text is stored for the invoice print but the approved invoice layout does not read it yet. */

import { useCallback, useEffect, useState } from 'react';
import { GlassCard, GlassButton, GlassInput, GlassSkeletonRows, toast } from '@/components/glass';
import PageHeader from '@/components/PageHeader';
import { useLanguage } from '@/lib/i18n';

const API = '/api/settings/templates';
async function call(options) {
  const r = await fetch(API, { credentials: 'same-origin', cache: 'no-store', ...options });
  const b = (r.headers.get('content-type') || '').includes('json') ? await r.json() : {};
  if (!r.ok) throw new Error(b.error || `HTTP ${r.status}`);
  return b;
}

export default function TemplatesPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [form, setForm] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => { call().then(b => setForm(b.settings)).catch(e => setError(e.message)); }, []);
  useEffect(load, [load]);

  async function save(e) {
    e.preventDefault(); setBusy(true);
    try {
      const keys = ['voucher_footer_en', 'voucher_footer_ar', 'voucher_show_payment_method', 'invoice_terms_en', 'invoice_terms_ar', 'invoice_footer_en', 'invoice_footer_ar'];
      const { settings } = await call({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(keys.map(k => [k, form[k]]))) });
      setForm(settings); toast(L('Saved.', 'تم الحفظ.'), 'success');
    } catch (err) { toast(err.message, 'error'); } finally { setBusy(false); }
  }
  const text = (key, label, max, area) => (
    <label className="block"><span className="block text-[12px] font-medium text-[color:var(--tx-3)] mb-1.5">{label}</span>
      {area ? <textarea className="w-full rounded border border-[color:var(--bd)] bg-transparent p-2 text-sm" rows={4} maxLength={max} value={form[key] || ''} onChange={e => setForm({ ...form, [key]: e.target.value })} />
        : <GlassInput maxLength={max} value={form[key] || ''} onChange={e => setForm({ ...form, [key]: e.target.value })} />}</label>);

  return (
    <div className="space-y-4">
      <PageHeader title={L('Print templates', 'قوالب الطباعة')}
        description={L('Optional text for printed documents. Empty means the document prints as before. The approved invoice layout is not changed.', 'نص اختياري للمستندات المطبوعة. الفارغ يعني الطباعة كما كانت. لا يتغير تصميم الفاتورة المعتمد.')} />
      {error ? <p role="alert" className="text-sm">{error}</p> : !form ? <div role="status" aria-label={L('Loading', 'جارٍ التحميل')}><GlassSkeletonRows rows={5} cols={2} /></div> : (
        <form onSubmit={save} className="space-y-4">
          <GlassCard pad>
            <h2 className="text-sm font-semibold mb-3">{L('Receipt, payment and expense vouchers', 'سندات القبض والصرف والمصروفات')}</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {text('voucher_footer_en', L('Footer line (English)', 'سطر التذييل (إنجليزي)'), 300)}
              {text('voucher_footer_ar', L('Footer line (Arabic)', 'سطر التذييل (عربي)'), 300)}
            </div>
            <label className="mt-3 flex items-center gap-2 text-sm"><input type="checkbox" checked={!!form.voucher_show_payment_method} onChange={e => setForm({ ...form, voucher_show_payment_method: e.target.checked })} />
              {L('Show the payment method on the printed voucher', 'إظهار طريقة الدفع على السند المطبوع')}</label>
          </GlassCard>
          <GlassCard pad>
            <h2 className="text-sm font-semibold mb-1">{L('Invoices (stored, not printed yet)', 'الفواتير (محفوظة، لا تُطبع بعد)')}</h2>
            <p className="text-xs text-[color:var(--tx-3)] mb-3">{L('The approved invoice layout does not read these. They are kept so that adding them to the invoice print later is a change to the layout only.', 'لا يقرأ تصميم الفاتورة المعتمد هذه الحقول. تُحفظ ليكون إضافتها للطباعة لاحقاً تغييراً في التصميم فقط.')}</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {text('invoice_terms_en', L('Terms (English)', 'الشروط (إنجليزي)'), 2000, true)}
              {text('invoice_terms_ar', L('Terms (Arabic)', 'الشروط (عربي)'), 2000, true)}
              {text('invoice_footer_en', L('Footer line (English)', 'سطر التذييل (إنجليزي)'), 300)}
              {text('invoice_footer_ar', L('Footer line (Arabic)', 'سطر التذييل (عربي)'), 300)}
            </div>
          </GlassCard>
          <GlassButton type="submit" loading={busy}>{L('Save', 'حفظ')}</GlassButton>
        </form>)}
    </div>
  );
}

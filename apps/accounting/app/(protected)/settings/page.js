'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { GlassCard, GlassButton, GlassInput, GlassSelect, GlassField, toast } from '@/components/glass';
import { useLanguage } from '@/lib/i18n';

/* Structured national address required by ZATCA Phase 2 (BR-KSA-09, -37, -66). Enter it exactly as on the company's
   Saudi National Address certificate; the app never fills these in. */
const ADDRESS_FIELDS = [
  ['seller_street', 'Street name', 'اسم الشارع'],
  ['seller_building_number', 'Building number (4 digits)', 'رقم المبنى (4 أرقام)', { inputMode: 'numeric', maxLength: 4 }],
  ['seller_additional_street', 'Additional street (optional)', 'الشارع الإضافي (اختياري)'],
  ['seller_plot_identification', 'Additional number (4 digits, optional)', 'الرقم الإضافي (4 أرقام، اختياري)', { inputMode: 'numeric', maxLength: 4 }],
  ['seller_district', 'District', 'الحي'],
  ['seller_city', 'City', 'المدينة'],
  ['seller_postal_code', 'Postal code (5 digits)', 'الرمز البريدي (5 أرقام)', { inputMode: 'numeric', maxLength: 5 }],
];

export default function SettingsPage() {
  const { lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [form, setForm] = useState({});
  const [fieldErrors, setFieldErrors] = useState({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);

  function load() {
    setLoading(true); setLoadError('');
    fetch('/api/settings', { credentials: 'same-origin' })
      .then(async r => { const b = await r.json().catch(() => ({})); if (!r.ok) throw new Error(b.error || 'Could not load settings.'); setForm(b.settings || {}); })
      .catch(e => setLoadError(e.message))
      .finally(() => setLoading(false));
  }
  useEffect(load, []);

  const set = key => e => { const value = e.target.value; setForm(f => ({ ...f, [key]: value })); setFieldErrors(fe => ({ ...fe, [key]: undefined })); };

  async function save() {
    setSaving(true);
    try {
      const res = await fetch('/api/settings', { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) { setFieldErrors(body.fields || {}); throw new Error(body.error || L('Save failed', 'تعذر الحفظ')); }
      toast(L('Settings saved', 'تم حفظ الإعدادات'), 'success');
      setForm(body.settings); setFieldErrors({});
    } catch (e) { toast(e.message, 'error'); }
    finally { setSaving(false); }
  }

  if (loading) return <div className="text-center text-[color:var(--tx-3)] py-12">{L('Loading…', 'جارٍ التحميل…')}</div>;
  if (loadError) return (
    <div role="alert" className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-[color:var(--tx)]">
      {L('Could not load settings. ', 'تعذر تحميل الإعدادات. ')}<button type="button" className="underline" onClick={load}>{L('Retry', 'إعادة المحاولة')}</button>
    </div>
  );

  const addressComplete = form.seller_street && form.seller_district && form.seller_city && /^\d{4}$/.test(form.seller_building_number || '') && /^\d{5}$/.test(form.seller_postal_code || '');

  return (
    <div className="space-y-6 max-w-3xl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Accounting Settings', 'إعدادات المحاسبة')}</h1>
        <div className="flex flex-wrap gap-2">
          <Link href="/settings/accounting"><GlassButton variant="secondary">{L('Accounting setup', 'إعداد المحاسبة')}</GlassButton></Link>
          <Link href="/settings/data-import"><GlassButton variant="secondary">{L('Data import', 'استيراد البيانات')}</GlassButton></Link>
          <Link href="/settings/integrations"><GlassButton variant="secondary">{L('Integrations', 'التكاملات')}</GlassButton></Link>
        </div>
      </div>

      <GlassCard>
        <h3 className="text-sm font-semibold text-[color:var(--tx-2)] mb-4">{L('Company Information', 'معلومات الشركة')}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <GlassField label={L('Company Name (English)', 'اسم الشركة (إنجليزي)')}><GlassInput value={form.company_name || ''} onChange={set('company_name')} /></GlassField>
          <GlassField label={L('Company Name (Arabic)', 'اسم الشركة (عربي)')}><GlassInput value={form.company_name_ar || ''} onChange={set('company_name_ar')} dir="rtl" /></GlassField>
          <GlassField label={L('VAT Number', 'الرقم الضريبي')}><GlassInput value={form.vat_number || ''} onChange={set('vat_number')} dir="ltr" /></GlassField>
          <GlassField label={L('CR Number', 'رقم السجل التجاري')}><GlassInput value={form.cr_number || ''} onChange={set('cr_number')} dir="ltr" /></GlassField>
          <GlassField label={L('Phone', 'الهاتف')}><GlassInput value={form.phone || ''} onChange={set('phone')} dir="ltr" /></GlassField>
          <GlassField label={L('Email', 'البريد الإلكتروني')}><GlassInput type="email" value={form.email || ''} onChange={set('email')} dir="ltr" /></GlassField>
        </div>
      </GlassCard>

      <GlassCard>
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[color:var(--tx-2)]">{L('National address (ZATCA e-invoicing)', 'العنوان الوطني (الفوترة الإلكترونية - زاتكا)')}</h3>
          <span className={`rounded-full px-2 py-0.5 text-xs ${addressComplete ? 'bg-emerald-500/15 text-emerald-300' : 'bg-amber-500/15 text-amber-300'}`}>
            {addressComplete ? L('Complete', 'مكتمل') : L('Incomplete', 'غير مكتمل')}
          </span>
        </div>
        <p className="mb-4 text-xs text-[color:var(--tx-3)]">
          {L('Enter the address exactly as on the company’s Saudi National Address certificate. Leave a field empty if you do not have it: the ZATCA check will report it rather than use a guess.',
             'أدخل العنوان كما هو في شهادة العنوان الوطني للشركة. اترك الحقل فارغاً إن لم يتوفر لديك، وسيُظهر فحص زاتكا ذلك بدلاً من استخدام قيمة تخمينية.')}
        </p>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {ADDRESS_FIELDS.map(([key, en, ar, extra]) => (
            <GlassField key={key} label={L(en, ar)}>
              <GlassInput value={form[key] || ''} onChange={set(key)} aria-invalid={!!fieldErrors[key]} {...(extra || {})} />
              {fieldErrors[key] && <p role="alert" className="mt-1 text-xs text-red-300">{L(`Invalid: ${en}`, `قيمة غير صحيحة: ${ar}`)}</p>}
            </GlassField>
          ))}
          <GlassField label={L('Country', 'الدولة')}><GlassInput value={L('Saudi Arabia (SA)', 'المملكة العربية السعودية (SA)')} disabled /></GlassField>
        </div>
        {form.seller_address_updated_at && <p className="mt-3 text-xs text-[color:var(--tx-3)]">{L('Last changed', 'آخر تعديل')}: {String(form.seller_address_updated_at).slice(0, 16).replace('T', ' ')}</p>}
      </GlassCard>

      <GlassCard>
        <h3 className="text-sm font-semibold text-[color:var(--tx-2)] mb-4">{L('Financial Settings', 'الإعدادات المالية')}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <GlassField label={L('Default Currency', 'العملة الافتراضية')}>
            <GlassSelect value={form.default_currency || 'SAR'} onChange={set('default_currency')}>
              <option>SAR</option><option>USD</option><option>EUR</option><option>AED</option>
            </GlassSelect>
          </GlassField>
          <GlassField label={L('VAT Rate (%)', 'نسبة الضريبة (%)')}><GlassInput type="number" step="0.01" value={form.vat_rate ?? 15} onChange={set('vat_rate')} /></GlassField>
          <GlassField label={L('Fiscal Year Start (MM-DD)', 'بداية السنة المالية (شهر-يوم)')}><GlassInput placeholder="01-01" value={form.fiscal_year_start || ''} onChange={set('fiscal_year_start')} dir="ltr" /></GlassField>
        </div>
      </GlassCard>

      <GlassCard>
        <h3 className="text-sm font-semibold text-[color:var(--tx-2)] mb-4">{L('Numbering Prefixes', 'بادئات الترقيم')}</h3>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <GlassField label={L('Invoice Prefix', 'بادئة الفاتورة')}><GlassInput placeholder="INV-" value={form.invoice_prefix || ''} onChange={set('invoice_prefix')} dir="ltr" /></GlassField>
          <GlassField label={L('Bill Prefix', 'بادئة فاتورة الشراء')}><GlassInput placeholder="BILL-" value={form.bill_prefix || ''} onChange={set('bill_prefix')} dir="ltr" /></GlassField>
          <GlassField label={L('Journal Prefix', 'بادئة القيد')}><GlassInput placeholder="JE-" value={form.journal_prefix || ''} onChange={set('journal_prefix')} dir="ltr" /></GlassField>
        </div>
      </GlassCard>

      <div className="flex justify-end">
        <GlassButton onClick={save} disabled={saving}>{saving ? L('Saving…', 'جارٍ الحفظ…') : L('Save Settings', 'حفظ الإعدادات')}</GlassButton>
      </div>
    </div>
  );
}

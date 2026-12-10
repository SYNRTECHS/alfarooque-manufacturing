'use client';

/* Tax codes: add, edit, deactivate. A code is never deleted; one that is used on a document keeps its rate and type. */

import { useState } from 'react';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassField, GlassModal, GlassTh, GlassTd, toast } from '@/components/glass';
import { api, useLoad, LoadState, Notice, TableWrap, count, errorText } from './shared';

const TYPE = { vat: ['VAT', 'ضريبة القيمة المضافة'], zero_rated: ['Zero rated', 'نسبة صفرية'], exempt: ['Exempt', 'معفى'], out_of_scope: ['Out of scope', 'خارج النطاق'] };
const EMPTY = { code: '', name: '', name_ar: '', rate_pct: '15', tax_type: 'vat' };
const rate = v => `${Number(v).toLocaleString('en-US', { maximumFractionDigits: 4 })}%`;

export default function TaxCodesTab({ lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const { data, error, loading, reload } = useLoad('/tax-codes');
  const [form, setForm] = useState(null);     // { id?, usage, ...fields }
  const [saving, setSaving] = useState('');
  const [formError, setFormError] = useState(null);
  const [rowError, setRowError] = useState(null);

  const typeText = t => (TYPE[t] ? L(TYPE[t][0], TYPE[t][1]) : t || '—');
  const set = patch => setForm(f => ({ ...f, ...patch, ...(patch.tax_type && patch.tax_type !== 'vat' ? { rate_pct: '0' } : {}) }));

  async function save() {
    setSaving('form'); setFormError(null);
    try {
      const locked = form.id && form.usage > 0;
      const body = form.id
        ? { id: form.id, code: form.code, name: form.name, name_ar: form.name_ar, ...(locked ? {} : { rate_pct: form.rate_pct, tax_type: form.tax_type }) }
        : { code: form.code, name: form.name, name_ar: form.name_ar, rate_pct: form.rate_pct, tax_type: form.tax_type };
      await api('/tax-codes', { method: form.id ? 'PATCH' : 'POST', body });
      toast(L('Tax code saved', 'تم حفظ رمز الضريبة'), 'success');
      setForm(null);
      await reload();
    } catch (e) { setFormError(e); }
    finally { setSaving(''); }
  }

  async function toggle(code) {
    setSaving(code.id); setRowError(null);
    try {
      await api('/tax-codes', { method: 'PATCH', body: { id: code.id, is_active: !code.is_active } });
      toast(code.is_active ? L('Tax code deactivated', 'تم تعطيل رمز الضريبة') : L('Tax code reactivated', 'تمت إعادة تفعيل رمز الضريبة'), 'success');
      await reload();
    } catch (e) { setRowError(e); }
    finally { setSaving(''); }
  }

  const codes = (data && data.tax_codes) || [];
  return (
    <LoadState loading={loading && !data} error={!data ? error : null} lang={lang} onRetry={reload}>
      {data && (
        <GlassCard pad>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-[color:var(--tx)]">{L('Tax codes', 'رموز الضريبة')}</h2>
              <p className="mt-1 text-xs text-[color:var(--tx-3)]">
                {L('A code cannot be deleted. Deactivate it to stop it being chosen on new documents. Once a code is used on a document line its rate and type are fixed: add a new code for a new rate.',
                  'لا يمكن حذف رمز. عطّله لمنع اختياره في المستندات الجديدة. بعد استخدام الرمز في سطر مستند تثبت نسبته ونوعه: أضف رمزاً جديداً للنسبة الجديدة.')}
              </p>
            </div>
            <GlassButton onClick={() => { setFormError(null); setForm({ ...EMPTY, usage: 0 }); }}>{L('Add tax code', 'إضافة رمز ضريبة')}</GlassButton>
          </div>
          {rowError && <div className="mt-3"><Notice tone="error">{errorText(rowError, lang)}</Notice></div>}
          <div className="mt-3">
            {codes.length === 0 ? (
              <p className="py-8 text-center text-sm text-[color:var(--tx-3)]">{L('No tax codes yet. Add the codes your documents use.', 'لا توجد رموز ضريبة بعد. أضف الرموز التي تستخدمها مستنداتك.')}</p>
            ) : (
              <TableWrap caption={L('Tax codes', 'رموز الضريبة')}>
                <thead><tr>
                  <GlassTh>{L('Code', 'الرمز')}</GlassTh><GlassTh>{L('Name', 'الاسم')}</GlassTh><GlassTh>{L('Rate', 'النسبة')}</GlassTh><GlassTh>{L('Type', 'النوع')}</GlassTh>
                  <GlassTh>{L('Used on lines', 'مستخدم في أسطر')}</GlassTh><GlassTh>{L('Status', 'الحالة')}</GlassTh><GlassTh><span className="sr-only">{L('Actions', 'إجراءات')}</span></GlassTh>
                </tr></thead>
                <tbody>
                  {codes.map(c => (
                    <tr key={c.id}>
                      <GlassTd><span dir="ltr">{c.code}</span></GlassTd>
                      <GlassTd className="!whitespace-normal min-w-[160px]">{(lang === 'ar' && c.name_ar) || c.name}</GlassTd>
                      <GlassTd><span dir="ltr" className="tabular-nums">{rate(c.rate_pct)}</span></GlassTd>
                      <GlassTd>{typeText(c.tax_type)}</GlassTd>
                      <GlassTd><span dir="ltr" className="tabular-nums">{count(c.usage)}</span></GlassTd>
                      <GlassTd>{c.is_active ? <GlassBadge tone="emerald">{L('Active', 'نشط')}</GlassBadge> : <GlassBadge tone="neutral">{L('Inactive', 'غير نشط')}</GlassBadge>}</GlassTd>
                      <GlassTd>
                        <span className="flex flex-wrap gap-2">
                          <GlassButton size="sm" variant="secondary" aria-label={L(`Edit tax code ${c.code}`, `تعديل رمز الضريبة ${c.code}`)}
                            onClick={() => { setFormError(null); setForm({ id: c.id, usage: Number(c.usage) || 0, code: c.code || '', name: c.name || '', name_ar: c.name_ar || '', rate_pct: String(Number(c.rate_pct)), tax_type: c.tax_type || 'vat' }); }}>{L('Edit', 'تعديل')}</GlassButton>
                          <GlassButton size="sm" variant="secondary" loading={saving === c.id} disabled={!!saving} onClick={() => toggle(c)}
                            aria-label={c.is_active ? L(`Deactivate tax code ${c.code}`, `تعطيل رمز الضريبة ${c.code}`) : L(`Reactivate tax code ${c.code}`, `إعادة تفعيل رمز الضريبة ${c.code}`)}>
                            {c.is_active ? L('Deactivate', 'تعطيل') : L('Reactivate', 'إعادة تفعيل')}</GlassButton>
                        </span>
                      </GlassTd>
                    </tr>
                  ))}
                </tbody>
              </TableWrap>
            )}
          </div>

          {form && (
            <GlassModal title={form.id ? L('Edit tax code', 'تعديل رمز الضريبة') : L('Add tax code', 'إضافة رمز ضريبة')} onClose={() => !saving && setForm(null)}
              footer={<>
                <GlassButton variant="secondary" onClick={() => setForm(null)} disabled={!!saving}>{L('Cancel', 'إلغاء')}</GlassButton>
                <GlassButton onClick={save} loading={saving === 'form'} disabled={!form.code.trim() || !form.name.trim()}>{L('Save', 'حفظ')}</GlassButton>
              </>}>
              <div className="space-y-3">
                {formError && <Notice tone="error">{errorText(formError, lang)}</Notice>}
                {form.id && form.usage > 0 && (
                  <Notice tone="warn">{L(`Used on ${count(form.usage)} document lines: the rate and type cannot change.`, `مستخدم في ${count(form.usage)} سطر مستند: لا يمكن تغيير النسبة والنوع.`)}</Notice>
                )}
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <GlassField label={L('Code', 'الرمز')} required><GlassInput dir="ltr" maxLength={30} value={form.code} onChange={e => set({ code: e.target.value })} /></GlassField>
                  <GlassField label={L('Type', 'النوع')}>
                    <GlassSelect value={form.tax_type} disabled={form.id && form.usage > 0} onChange={e => set({ tax_type: e.target.value })}>
                      {Object.keys(TYPE).map(t => <option key={t} value={t}>{typeText(t)}</option>)}
                    </GlassSelect>
                  </GlassField>
                  <GlassField label={L('Name', 'الاسم')} required><GlassInput maxLength={120} value={form.name} onChange={e => set({ name: e.target.value })} /></GlassField>
                  <GlassField label={L('Name in Arabic', 'الاسم بالعربية')}><GlassInput dir="rtl" maxLength={120} value={form.name_ar} onChange={e => set({ name_ar: e.target.value })} /></GlassField>
                  <GlassField label={L('Rate %', 'النسبة %')} required>
                    <GlassInput dir="ltr" inputMode="decimal" value={form.rate_pct} disabled={(form.id && form.usage > 0) || form.tax_type !== 'vat'} onChange={e => set({ rate_pct: e.target.value })} />
                  </GlassField>
                </div>
                {form.tax_type !== 'vat' && <p className="text-xs text-[color:var(--tx-3)]">{L('Only a VAT code carries a rate; this type is 0%.', 'النسبة لرمز ضريبة القيمة المضافة فقط؛ هذا النوع 0%.')}</p>}
              </div>
            </GlassModal>
          )}
        </GlassCard>
      )}
    </LoadState>
  );
}

'use client';

import { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { GlassButton, GlassInput, GlassSelect, GlassModal, GlassField, toast } from '@/components/glass';
import DocumentRegisterList from '@/components/DocumentRegisterList';
import SmartLifeSyncBar from '@/components/SmartLifeSyncBar';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { computeDocument, lineErrorText } from '@/lib/documentMath';
import { documentRequest, newIdempotencyKey } from '@/lib/documentActions';

const STATUS_AR = { Draft: 'مسودة', Posted: 'مرحّلة', 'Partially Paid': 'مدفوعة جزئياً', Paid: 'مدفوعة', Reversed: 'معكوسة' };


const emptyLine = () => ({ description: '', qty: 1, unit_price: '', discount_pct: 0, tax_rate: 15, inv_product_id: '' });

/* Structured buyer address (migration v11), shown when a buyer VAT number makes the invoice a ZATCA standard invoice. */
const BUYER_FIELDS = [
  ['customer_street', 'Street', 'الشارع'],
  ['customer_building_number', 'Building number (4 digits)', 'رقم المبنى (4 أرقام)', { inputMode: 'numeric', maxLength: 4, dir: 'ltr' }],
  ['customer_additional_street', 'Additional street (optional)', 'الشارع الإضافي (اختياري)'],
  ['customer_plot_identification', 'Additional number (optional)', 'الرقم الإضافي (اختياري)', { inputMode: 'numeric', maxLength: 4, dir: 'ltr' }],
  ['customer_district', 'District', 'الحي'],
  ['customer_city', 'City', 'المدينة'],
  ['customer_postal_code', 'Postal code (5 digits)', 'الرمز البريدي (5 أرقام)', { inputMode: 'numeric', maxLength: 5, dir: 'ltr' }],
  ['customer_country_code', 'Country code', 'رمز الدولة', { maxLength: 2, dir: 'ltr', placeholder: 'SA' }],
];

export default function InvoicesPage() {
  const { t, lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState({});
  const [lines, setLines] = useState([emptyLine()]);
  const [saving, setSaving] = useState(false);
  const [idemKey, setIdemKey] = useState(() => newIdempotencyKey());
  const [busyId, setBusyId] = useState('');
  const [editing, setEditing] = useState(null);
  const [warehouses, setWarehouses] = useState([]);
  const [itemQuery, setItemQuery] = useState({});
  const [itemResults, setItemResults] = useState({});
  const [reloadToken, setReloadToken] = useState(0);
  const [caps, setCaps] = useState(null);
  const perm = useModulePermission('sales-invoices');
  const refresh = () => setReloadToken(n => n + 1);


  /* Exact-decimal preview using the same engine and rounding as the database (lib/documentMath.js). */
  const preview = useMemo(() => {
    const filled = lines.filter(l => l.description || l.unit_price !== '');
    if (!filled.length) return { error: '', totals: null };
    try { return { error: '', totals: computeDocument(filled).totals }; }
    catch (e) { return { error: lineErrorText(e, lang), totals: null }; }
  }, [lines, lang]);
  const hasLines = !!preview.totals;

  function updateLine(i, patch) { setLines(ls => ls.map((l, idx) => idx === i ? { ...l, ...patch } : l)); }
  function addLine() { setLines(ls => [...ls, emptyLine()]); }
  function removeLine(i) { setLines(ls => ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls); }

  /* Warehouse list for stock-tracked sales (a sale with a warehouse issues stock for lines linked to a product when posted). */
  useEffect(() => {
    if (showForm && warehouses.length === 0) {
      fetch('/api/warehouses', { credentials: 'same-origin' }).then(r => r.json()).then(b => setWarehouses(b.warehouses || [])).catch(() => {});
    }
  }, [showForm, warehouses.length]);

  function searchInventoryItem(i, q) {
    setItemQuery(m => ({ ...m, [i]: q }));
    if (q.trim().length < 2) { setItemResults(m => ({ ...m, [i]: null })); return; }
    fetch('/api/inventory-search?q=' + encodeURIComponent(q), { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : null)
      .then(d => setItemResults(m => ({ ...m, [i]: d })))
      .catch(() => {});
  }
  function pickProduct(i, item) {
    updateLine(i, { description: item.name, unit_price: item.selling_price ?? item.price ?? '', inv_product_id: item.id });
    setItemResults(m => ({ ...m, [i]: null }));
    setItemQuery(m => { const next = { ...m }; delete next[i]; return next; });
  }

  function openNew() {
    setEditing(null);
    setForm({ invoice_date: new Date().toISOString().slice(0, 10) });
    setLines([emptyLine()]);
    setItemQuery({}); setItemResults({});
    setIdemKey(newIdempotencyKey());
    setShowForm(true);
  }

  /* Reopen a draft for editing: the server copy is the source, and the save carries its version so a stale edit is refused. */
  async function openEdit(doc) {
    setBusyId(doc.id);
    try {
      const res = await fetch(`/api/invoices/${doc.id}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.invoice) throw new Error(body.error || 'Could not load the draft.');
      const v = body.invoice;
      if (v.status !== 'Draft') throw new Error('Only drafts can be edited.');
      setForm({
        customer_name: v.customer_name || '', customer_email: v.customer_email || '', customer_vat_number: v.customer_vat_number || '',
        invoice_date: v.invoice_date || '', due_date: v.due_date || '', currency: v.currency || 'SAR', notes: v.notes || '',
        warehouse_id: v.warehouse_id || '',
        ...Object.fromEntries(BUYER_FIELDS.map(([k]) => [k, v[k] || ''])),
      });
      setLines((body.lines || []).map(l => ({
        description: l.description || '', qty: l.qty, unit_price: l.unit_price, discount_pct: l.discount_pct ?? 0, tax_rate: l.tax_rate ?? 0,
        inv_product_id: l.inv_product_id || '',
      })));
      setItemQuery({}); setItemResults({});
      setEditing({ id: v.id, version: v.version });
      setShowForm(true);
    } catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); }
  }

  /* Detail page "Edit" links here with ?edit=<id>. Read once on mount; window.location avoids a Suspense boundary. */
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('edit');
    if (id) { window.history.replaceState(null, '', window.location.pathname); openEdit({ id }); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function saveInvoice() {
    if (!hasLines) { toast(preview.error || L('Add at least one line with a description and price.', 'أضف بنداً واحداً على الأقل بوصف وسعر.'), 'error'); return; }
    setSaving(true);
    try {
      const payload = { ...form, lines: lines.filter(l => l.description) };
      if (editing) {
        await documentRequest(`/api/invoices/${editing.id}`, 'PATCH', { ...payload, action: 'save', expected_version: editing.version });
        toast(L('Draft updated.', 'تم تحديث المسودة.'), 'success');
      } else {
        await documentRequest('/api/invoices', 'POST', payload, idemKey);
        toast(L('Draft saved. Post it to give it an invoice number.', 'تم حفظ المسودة. رحّلها ليُخصَّص لها رقم فاتورة.'), 'success');
      }
      setShowForm(false);
      setEditing(null);
      setForm({});
      setLines([emptyLine()]);
      setIdemKey(newIdempotencyKey());
      refresh();
    } catch (e) { toast(e.message, 'error'); }
    finally { setSaving(false); }
  }

  async function act(doc, body, okMessage) {
    setBusyId(doc.id);
    try { await documentRequest(`/api/invoices/${doc.id}`, 'PATCH', { ...body, expected_version: doc.version }); toast(okMessage, 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }
  const issueDoc = doc => { if (confirm('Post this invoice? It gets its number, posts to the ledger (and stock where applicable) and can no longer be edited.')) act(doc, { action: 'post' }, 'Invoice posted'); };
  const cancelDoc = doc => { const reason = prompt('Reason for the credit note reversing this posted invoice:'); if (reason && reason.trim()) act(doc, { action: 'reverse', reason }, 'Invoice reversed'); };

  async function del(doc) {
    if (!confirm('Delete this draft invoice?')) return;
    setBusyId(doc.id);
    try { await documentRequest(`/api/invoices/${doc.id}`, 'DELETE'); toast(L('Draft deleted.', 'تم حذف المسودة.'), 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Sales Invoices', 'فواتير المبيعات')}</h1>
        {perm.add && <GlassButton onClick={openNew}>{L('+ New sales invoice', '+ فاتورة مبيعات جديدة')}</GlassButton>}
      </div>
      {caps && !caps.invoicePosting && <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">{L('Posting new Alfarooque invoices is switched off (ZATCA Phase 2 is not implemented here): drafts only.', 'ترحيل فواتير المبيعات الجديدة متوقف (المرحلة الثانية من فاتورة غير منفذة هنا): مسودات فقط.')}</div>}

      <SmartLifeSyncBar moduleKey="sales-invoices" onSynced={refresh} />
      <DocumentRegisterList canExport={!!perm.export} canCorrect={!!perm.edit} kind="sale" reloadToken={reloadToken} onCapabilities={setCaps} renderNativeActions={doc => (
        <>
          {doc.status === 'Draft' && perm.edit && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => openEdit(doc)}>{L('Edit', 'تعديل')}</GlassButton>}
          {doc.status === 'Draft' && perm.post && caps?.invoicePosting && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => issueDoc(doc)}>{L('Post', 'ترحيل')}</GlassButton>}
          {doc.status === 'Draft' && perm.delete && <GlassButton variant="danger" size="sm" disabled={busyId === doc.id} onClick={() => del(doc)}>{L('Delete', 'حذف')}</GlassButton>}
          {doc.status === 'Posted' && perm.reverse && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => cancelDoc(doc)}>{L('Credit note', 'إشعار دائن')}</GlassButton>}
        </>
      )} />

      {showForm && (
        <GlassModal title={editing ? L('Edit draft invoice', 'تعديل مسودة الفاتورة') : L('New Invoice', 'فاتورة جديدة')} onClose={() => setShowForm(false)} footer={
          <div className="flex gap-2 justify-end">
            <GlassButton variant="secondary" onClick={() => setShowForm(false)}>{L('Cancel', 'إلغاء')}</GlassButton>
            <GlassButton onClick={saveInvoice} disabled={saving}>{saving ? L('Saving…', 'جارٍ الحفظ…') : L('Save draft', 'حفظ كمسودة')}</GlassButton>
          </div>
        }>
          <div className="grid grid-cols-2 gap-4">
            <GlassField label={L('Customer Name', 'اسم العميل')} required>
              <GlassInput value={form.customer_name || ''} onChange={e => setForm(f => ({ ...f, customer_name: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Customer Email', 'بريد العميل')}>
              <GlassInput type="email" value={form.customer_email || ''} onChange={e => setForm(f => ({ ...f, customer_email: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Customer VAT Number', 'الرقم الضريبي للعميل')}>
              <GlassInput value={form.customer_vat_number || ''} onChange={e => setForm(f => ({ ...f, customer_vat_number: e.target.value }))} dir="ltr" />
            </GlassField>
            {String(form.customer_vat_number || '').trim() && (
              <div className="col-span-2 rounded-lg border border-white/10 p-3">
                <p className="text-xs text-gray-400 mb-2">{L('Buyer national address — required by ZATCA for a standard (B2B) invoice to a VAT-registered buyer.', 'العنوان الوطني للمشتري — مطلوب من هيئة الزكاة والضريبة والجمارك للفاتورة الضريبية (B2B) لمشترٍ مسجل في ضريبة القيمة المضافة.')}</p>
                <div className="grid grid-cols-2 gap-3">
                  {BUYER_FIELDS.map(([key, en, ar, extra]) => (
                    <GlassField key={key} label={L(en, ar)}>
                      <GlassInput value={form[key] || ''} onChange={e => setForm(f => ({ ...f, [key]: e.target.value }))} {...(extra || {})} />
                    </GlassField>
                  ))}
                </div>
              </div>
            )}
            <GlassField label={L('Invoice Date', 'تاريخ الفاتورة')}>
              <GlassInput type="date" value={form.invoice_date || ''} onChange={e => setForm(f => ({ ...f, invoice_date: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Due Date', 'تاريخ الاستحقاق')}>
              <GlassInput type="date" value={form.due_date || ''} onChange={e => setForm(f => ({ ...f, due_date: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Currency', 'العملة')}>
              <GlassSelect value={form.currency || 'SAR'} onChange={e => setForm(f => ({ ...f, currency: e.target.value }))}>
                <option>SAR</option><option>USD</option><option>EUR</option><option>AED</option>
              </GlassSelect>
            </GlassField>
            <GlassField label={L('Warehouse (stock issue)', 'المستودع (صرف مخزون)')}>
              <GlassSelect value={form.warehouse_id || ''} onChange={e => setForm(f => ({ ...f, warehouse_id: e.target.value }))}>
                <option value="">{L('None — service or no stock movement', 'بدون — خدمة أو بلا حركة مخزون')}</option>
                {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
              </GlassSelect>
            </GlassField>
          </div>

          <div className="mt-4">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">{L('Line Items', 'البنود')}</span>
              <GlassButton variant="secondary" size="sm" onClick={addLine}>{L('+ Add Line', '+ إضافة بند')}</GlassButton>
            </div>
            <div className="space-y-2">
              <div className="grid grid-cols-12 gap-2 text-xs text-slate-400" aria-hidden="true">
                <span className="col-span-3">{L('Item', 'الصنف')}</span><span className="col-span-2">{L('Qty', 'الكمية')}</span><span className="col-span-2">{L('Unit price', 'سعر الوحدة')}</span>
                <span className="col-span-2">{L('Disc %', 'الخصم %')}</span><span className="col-span-2">{L('VAT %', 'الضريبة %')}</span>
              </div>
              {lines.map((l, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center relative">
                  <div className="col-span-3">
                    <GlassInput placeholder={form.warehouse_id ? 'Search product or type a description…' : 'Description'} aria-label={`Line ${i + 1} description`}
                      value={itemQuery[i] ?? l.description}
                      onChange={e => { if (form.warehouse_id) searchInventoryItem(i, e.target.value); updateLine(i, { description: e.target.value, inv_product_id: '' }); }} />
                    {l.inv_product_id && <span className="text-[10px] text-emerald-400">Stock item</span>}
                    {form.warehouse_id && itemResults[i]?.products?.length > 0 && (
                      <div className="absolute z-30 mt-1 w-full max-w-xs rounded-lg border border-white/10 bg-slate-900 shadow-lg max-h-56 overflow-y-auto">
                        {itemResults[i].products.map(p => (
                          <button key={p.id} type="button" onClick={() => pickProduct(i, p)} className="block w-full text-start px-3 py-2 text-sm hover:bg-white/5 text-white">
                            {p.name} <span className="text-xs text-slate-400">({p.sku || '—'})</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="col-span-2"><GlassInput type="number" placeholder="Qty" aria-label={`Line ${i + 1} quantity`} value={l.qty} onChange={e => updateLine(i, { qty: e.target.value })} dir="ltr" /></div>
                  <div className="col-span-2"><GlassInput type="number" placeholder="Unit Price" aria-label={`Line ${i + 1} unit price`} value={l.unit_price} onChange={e => updateLine(i, { unit_price: e.target.value })} dir="ltr" /></div>
                  <div className="col-span-2"><GlassInput type="number" placeholder="Disc %" aria-label={`Line ${i + 1} discount percent`} value={l.discount_pct} onChange={e => updateLine(i, { discount_pct: e.target.value })} dir="ltr" /></div>
                  <div className="col-span-2"><GlassInput type="number" placeholder="Tax %" aria-label={`Line ${i + 1} VAT percent`} value={l.tax_rate} onChange={e => updateLine(i, { tax_rate: e.target.value })} dir="ltr" /></div>
                  <div className="col-span-1"><GlassButton variant="danger" size="sm" onClick={() => removeLine(i)} disabled={lines.length <= 1}>✕</GlassButton></div>
                </div>
              ))}
            </div>
            {preview.error && <div className="mt-3 text-sm text-red-400">{preview.error}</div>}
            {hasLines && (
              <div className="flex justify-end gap-6 mt-3 text-sm text-slate-300" dir="ltr">
                <span>Subtotal: {preview.totals.subtotal}</span>
                {Number(preview.totals.discount) > 0 && <span>Discount: {preview.totals.discount}</span>}
                <span>VAT: {preview.totals.tax}</span>
                <span className="font-semibold text-white">Total: {preview.totals.total}</span>
              </div>
            )}
          </div>
        </GlassModal>
      )}
    </div>
  );
}

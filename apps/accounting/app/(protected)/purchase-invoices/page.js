'use client';

import { useState, useEffect, useMemo } from 'react';
import Link from 'next/link';
import { GlassButton, GlassInput, GlassSelect, GlassModal, GlassField, toast } from '@/components/glass';
import DocumentRegisterList from '@/components/DocumentRegisterList';
import SmartLifeSyncBar from '@/components/SmartLifeSyncBar';
import { useModulePermission } from '@/lib/useModulePermission';
import { useLanguage } from '@/lib/i18n';
import { computeDocument, lineErrorText } from '@/lib/documentMath';
import { documentRequest, newIdempotencyKey } from '@/lib/documentActions';

const STATUS_AR = { Draft: 'مسودة', Posted: 'مرحّلة', 'Partially Paid': 'مدفوعة جزئياً', Paid: 'مدفوعة', Reversed: 'معكوسة' };

const DESTINATIONS = [
  { value: '', label: 'None (expense only)' },
  { value: 'warehouse', label: 'Warehouse — increase Inventory' },
  { value: 'project', label: 'Running Project — assign cost, no inventory change' },
  { value: 'asset', label: 'Company Asset — register Fixed Asset' },
];
const emptyLine = () => ({ description: '', qty: 1, unit_price: '', discount_pct: 0, tax_rate: 15, inv_product_id: '', inv_material_id: '' });

export default function BillsPage() {
  const { t, lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState({});
  const [lines, setLines] = useState([emptyLine()]);
  const [saving, setSaving] = useState(false);
  const [idemKey, setIdemKey] = useState(() => newIdempotencyKey());
  const [busyId, setBusyId] = useState('');
  const [warehouses, setWarehouses] = useState([]);
  const [itemQuery, setItemQuery] = useState({});
  const [itemResults, setItemResults] = useState({});
  const [reloadToken, setReloadToken] = useState(0);
  const [caps, setCaps] = useState(null);
  const perm = useModulePermission('purchases');
  const refresh = () => setReloadToken(n => n + 1);


  useEffect(() => {
    if (form.destination_type === 'warehouse' && warehouses.length === 0) {
      fetch('/api/warehouses', { credentials: 'same-origin' }).then(r => r.json()).then(b => setWarehouses(b.warehouses || [])).catch(() => {});
    }
  }, [form.destination_type, warehouses.length]);

  function searchInventoryItem(i, q) {
    setItemQuery(m => ({ ...m, [i]: q }));
    if (q.trim().length < 2) { setItemResults(m => ({ ...m, [i]: null })); return; }
    fetch('/api/inventory-search?q=' + encodeURIComponent(q), { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : null)
      .then(d => setItemResults(m => ({ ...m, [i]: d })))
      .catch(() => {});
  }
  function pickInventoryItem(i, item, kind) {
    updateLine(i, {
      description: item.name,
      unit_price: item.cost_price || 0,
      inv_product_id: kind === 'product' ? item.id : '',
      inv_material_id: kind === 'material' ? item.id : '',
    });
    setItemResults(m => ({ ...m, [i]: null }));
    /* Drop the query so the field falls back to the picked item's name (an empty string would hide it). */
    setItemQuery(m => { const next = { ...m }; delete next[i]; return next; });
  }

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

  function openNew() {
    setEditing(null);
    setForm({ bill_date: new Date().toISOString().slice(0, 10) });
    setLines([emptyLine()]);
    setItemQuery({}); setItemResults({});
    setIdemKey(newIdempotencyKey());
    setShowForm(true);
  }

  /* Reopen a draft for editing: the server copy is the source, and the save carries its version so a stale edit is refused. */
  async function openEdit(doc) {
    setBusyId(doc.id);
    try {
      const res = await fetch(`/api/bills/${doc.id}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.bill) throw new Error(body.error || 'Could not load the draft.');
      const b = body.bill;
      if (b.status !== 'Draft') throw new Error('Only drafts can be edited.');
      setForm({
        vendor_name: b.vendor_name || '', vendor_email: b.vendor_email || '', vendor_vat_number: b.vendor_vat_number || '',
        bill_date: b.bill_date || '', due_date: b.due_date || '', currency: b.currency || 'SAR', notes: b.notes || '',
        destination_type: b.destination_type || '', destination_warehouse_id: b.destination_warehouse_id || '',
        project_id: b.project_id || '', asset_category: b.asset_category || '',
      });
      setLines((body.lines || []).map(l => ({
        description: l.description || '', qty: l.qty, unit_price: l.unit_price, discount_pct: l.discount_pct ?? 0, tax_rate: l.tax_rate ?? 0,
        inv_product_id: l.inv_product_id || '', inv_material_id: l.inv_material_id || '',
      })));
      setItemQuery({}); setItemResults({});
      setEditing({ id: b.id, version: b.version });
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

  async function saveBill() {
    if (!hasLines) { toast(preview.error || L('Add at least one line with a description and price.', 'أضف بنداً واحداً على الأقل بوصف وسعر.'), 'error'); return; }
    setSaving(true);
    try {
      const payload = { ...form, lines: lines.filter(l => l.description) };
      if (editing) {
        await documentRequest(`/api/bills/${editing.id}`, 'PATCH', { ...payload, action: 'save', expected_version: editing.version });
        toast(L('Draft updated.', 'تم تحديث المسودة.'), 'success');
      } else {
        await documentRequest('/api/bills', 'POST', payload, idemKey);
        toast(L('Draft saved. Post it to give it a bill number.', 'تم حفظ المسودة. رحّلها ليُخصَّص لها رقم فاتورة مشتريات.'), 'success');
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
    try { await documentRequest(`/api/bills/${doc.id}`, 'PATCH', { ...body, expected_version: doc.version }); toast(okMessage, 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }
  const issueDoc = doc => { if (confirm('Post this bill? It gets its number, posts to the ledger (and stock where applicable) and can no longer be edited.')) act(doc, { action: 'post' }, 'Bill posted'); };
  const cancelDoc = doc => { const reason = prompt('Reason for reversing this posted bill:'); if (reason && reason.trim()) act(doc, { action: 'reverse', reason }, 'Bill reversed'); };

  async function del(doc) {
    if (!confirm('Delete this draft bill?')) return;
    setBusyId(doc.id);
    try { await documentRequest(`/api/bills/${doc.id}`, 'DELETE'); toast(L('Draft deleted.', 'تم حذف المسودة.'), 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Purchase Invoices', 'فواتير المشتريات')}</h1>
        {perm.add && <GlassButton onClick={openNew}>{L('+ New purchase invoice', '+ فاتورة مشتريات جديدة')}</GlassButton>}
      </div>
      {caps && !caps.billPosting && <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">{L('Posting new Alfarooque purchase invoices is switched off: drafts only.', 'ترحيل فواتير المشتريات الجديدة متوقف: مسودات فقط.')}</div>}

      <SmartLifeSyncBar moduleKey="purchases" onSynced={refresh} />
      <DocumentRegisterList canExport={!!perm.export} canCorrect={!!perm.edit} kind="purchase" reloadToken={reloadToken} onCapabilities={setCaps} renderNativeActions={doc => (
        <>
          {doc.status === 'Draft' && perm.edit && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => openEdit(doc)}>{L('Edit', 'تعديل')}</GlassButton>}
          {doc.status === 'Draft' && perm.post && caps?.billPosting && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => issueDoc(doc)}>{L('Post', 'ترحيل')}</GlassButton>}
          {doc.status === 'Draft' && perm.delete && <GlassButton variant="danger" size="sm" disabled={busyId === doc.id} onClick={() => del(doc)}>{L('Delete', 'حذف')}</GlassButton>}
          {doc.status === 'Posted' && perm.reverse && <GlassButton variant="secondary" size="sm" disabled={busyId === doc.id} onClick={() => cancelDoc(doc)}>{L('Reverse', 'عكس')}</GlassButton>}
        </>
      )} />

      {showForm && (
        <GlassModal title={editing ? L('Edit draft bill', 'تعديل مسودة فاتورة الشراء') : L('New Bill', 'فاتورة شراء جديدة')} onClose={() => setShowForm(false)} footer={
          <div className="flex gap-2 justify-end">
            <GlassButton variant="secondary" onClick={() => setShowForm(false)}>{L('Cancel', 'إلغاء')}</GlassButton>
            <GlassButton onClick={saveBill} disabled={saving}>{saving ? L('Saving…', 'جارٍ الحفظ…') : L('Save draft', 'حفظ كمسودة')}</GlassButton>
          </div>
        }>
          <div className="grid grid-cols-2 gap-4">
            <GlassField label={L('Vendor Name', 'اسم المورد')} required>
              <GlassInput value={form.vendor_name || ''} onChange={e => setForm(f => ({ ...f, vendor_name: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Vendor Email', 'بريد المورد')}>
              <GlassInput type="email" value={form.vendor_email || ''} onChange={e => setForm(f => ({ ...f, vendor_email: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Supplier VAT Number', 'الرقم الضريبي للمورد')}>
              <GlassInput value={form.vendor_vat_number || ''} onChange={e => setForm(f => ({ ...f, vendor_vat_number: e.target.value }))} dir="ltr" />
            </GlassField>
            <GlassField label={L('Bill Date', 'تاريخ الفاتورة')}>
              <GlassInput type="date" value={form.bill_date || ''} onChange={e => setForm(f => ({ ...f, bill_date: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Due Date', 'تاريخ الاستحقاق')}>
              <GlassInput type="date" value={form.due_date || ''} onChange={e => setForm(f => ({ ...f, due_date: e.target.value }))} />
            </GlassField>
            <GlassField label={L('Currency', 'العملة')}>
              <GlassSelect value={form.currency || 'SAR'} onChange={e => setForm(f => ({ ...f, currency: e.target.value }))}>
                <option>SAR</option><option>USD</option><option>EUR</option><option>AED</option>
              </GlassSelect>
            </GlassField>
          </div>

          <div className="mt-4 pt-4 border-t border-white/10">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Purchase Destination</span>
            <div className="grid grid-cols-2 gap-4 mt-2">
              <GlassField label={L('Destination', 'الوجهة')}>
                <GlassSelect value={form.destination_type || ''} onChange={e => setForm(f => ({ ...f, destination_type: e.target.value }))}>
                  {DESTINATIONS.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
                </GlassSelect>
              </GlassField>
              {form.destination_type === 'warehouse' && (
                <GlassField label={L('Warehouse', 'المستودع')} required>
                  <GlassSelect value={form.destination_warehouse_id || ''} onChange={e => setForm(f => ({ ...f, destination_warehouse_id: e.target.value }))}>
                    <option value="">Select warehouse…</option>
                    {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </GlassSelect>
                </GlassField>
              )}
              {form.destination_type === 'project' && (
                <GlassField label="Project ID">
                  <GlassInput value={form.project_id || ''} onChange={e => setForm(f => ({ ...f, project_id: e.target.value }))} placeholder="Project UUID" />
                </GlassField>
              )}
              {form.destination_type === 'asset' && (
                <GlassField label="Asset Category">
                  <GlassInput value={form.asset_category || ''} onChange={e => setForm(f => ({ ...f, asset_category: e.target.value }))} placeholder="e.g. Equipment, Machinery, Vehicles" />
                </GlassField>
              )}
            </div>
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
                    {form.destination_type === 'warehouse' ? (
                      <>
                        <GlassInput placeholder="Search inventory item…" value={itemQuery[i] ?? l.description} onChange={e => { searchInventoryItem(i, e.target.value); updateLine(i, { description: e.target.value }); }} />
                        {itemResults[i] && (itemResults[i].products?.length > 0 || itemResults[i].materials?.length > 0) && (
                          <div className="absolute z-30 mt-1 w-full max-w-xs rounded-lg border border-white/10 bg-slate-900 shadow-lg max-h-56 overflow-y-auto">
                            {(itemResults[i].products || []).map(p => (
                              <button key={'p:' + p.id} type="button" onClick={() => pickInventoryItem(i, p, 'product')} className="block w-full text-start px-3 py-2 text-sm hover:bg-white/5 text-white">
                                {p.name} <span className="text-xs text-slate-400">({p.sku || '—'})</span>
                              </button>
                            ))}
                            {(itemResults[i].materials || []).map(m => (
                              <button key={'m:' + m.id} type="button" onClick={() => pickInventoryItem(i, m, 'material')} className="block w-full text-start px-3 py-2 text-sm hover:bg-white/5 text-white">
                                {m.name} <span className="text-xs text-slate-400">({m.material_code || '—'})</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </>
                    ) : (
                      <GlassInput placeholder="Description" value={l.description} onChange={e => updateLine(i, { description: e.target.value })} />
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

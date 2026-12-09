'use client';

import { useState, useEffect, useMemo } from 'react';
import Link from 'next/link';
import { useLiveData } from '@/lib/useLiveData';
import { GlassCard, GlassBadge, GlassButton, GlassInput, GlassSelect, GlassModal, GlassField, toast, GlassTh, GlassTd } from '@/components/glass';
import { exportReportPdf } from '@/lib/reportPdf';
import DateFilter, { dateFilterLabel } from '@/components/DateFilter';
import { resolveDateRange } from '@/lib/resolveDateRange';
import ListPagination from '@/components/ListPagination';
import { useLanguage } from '@/lib/i18n';
import { computeDocument } from '@/lib/documentMath';
import { documentRequest, newIdempotencyKey } from '@/lib/documentActions';

const STATUSES = ['Draft', 'Posted', 'Partially Paid', 'Paid', 'Reversed'];
const STATUS_AR = { Draft: 'مسودة', Posted: 'مرحّلة', 'Partially Paid': 'مدفوعة جزئياً', Paid: 'مدفوعة', Reversed: 'معكوسة' };

const DESTINATIONS = [
  { value: '', label: 'None (expense only)' },
  { value: 'warehouse', label: 'Warehouse — increase Inventory' },
  { value: 'project', label: 'Running Project — assign cost, no inventory change' },
  { value: 'asset', label: 'Company Asset — register Fixed Asset' },
];
function statusTone(s) { return s === 'Paid' ? 'success' : s === 'Overdue' || s === 'Reversed' || s === 'Cancelled' ? 'error' : s === 'Posted' || s === 'Partially Paid' || s === 'Sent' || s === 'Unpaid' ? 'info' : 'neutral'; }
function fmt(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2 }); }
const emptyLine = () => ({ description: '', qty: 1, unit_price: '', discount_pct: 0, tax_rate: 15, inv_product_id: '', inv_material_id: '' });

export default function BillsPage() {
  const { t, lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [dateFilter, setDateFilter] = useState({ preset: 'all', from: null, to: null });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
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
  const [reportBusy, setReportBusy] = useState('');
  const { from: dateFrom, to: dateTo } = resolveDateRange(dateFilter);

  const params = useMemo(() => {
    const p = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (search) p.set('search', search);
    if (status) p.set('status', status);
    if (dateFrom) p.set('dateFrom', dateFrom);
    if (dateTo) p.set('dateTo', dateTo);
    return p;
  }, [page, pageSize, search, status, dateFrom, dateTo]);
  const { data, refresh } = useLiveData(`/api/bills?${params}`, 15000);
  const bills = data?.bills || [];
  const total = Number(data?.total) || 0;

  /* Same shared A4 report engine as the rest of Accounting. Walks every
     server page (500 at a time) under the active filters instead of only
     exporting the currently visible page. */
  async function fetchAllBills() {
    const all = [];
    for (let p = 1, guard = 0; guard < 100; guard += 1) {
      const qp = new URLSearchParams(params); qp.set('page', String(p)); qp.set('pageSize', '500');
      const res = await fetch(`/api/bills?${qp}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => ({}));
      const batch = Array.isArray(body.bills) ? body.bills : [];
      all.push(...batch);
      if (!batch.length || batch.length < 500 || all.length >= Number(body.total || 0)) break;
      p += 1;
    }
    return all;
  }

  async function runReport(action) {
    setReportBusy(action);
    try {
      const all = await fetchAllBills();
      await exportReportPdf({
        title: 'Bills Report' + (status ? ` — ${status}` : '') + (dateFilter.preset !== 'all' ? ` — Period: ${dateFilterLabel(dateFilter, t, lang)}` : '') + (search.trim() ? ` — Search: "${search.trim()}"` : ''),
        columns: [
          { key: 'bill_number', header: 'Number' }, { key: 'vendor_name', header: 'Vendor' },
          { key: 'bill_date', header: 'Date' }, { key: 'due_date', header: 'Due' },
          { key: 'totalText', header: 'Total' }, { key: 'status', header: 'Status' },
        ],
        rows: all.map(b => ({ ...b, bill_number: b.bill_number || String(b.id).slice(0, 8), due_date: b.due_date || '—', totalText: `SAR ${fmt(b.total_amount)}` })),
        totals: [['Bills exported', String(all.length)]],
        fileName: 'bills-report.pdf', action,
      });
    } catch (e) { toast(e.message || 'Could not generate report.', 'error'); }
    finally { setReportBusy(''); }
  }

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
    catch (e) { return { error: e.message, totals: null }; }
  }, [lines]);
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
    if (!hasLines) { toast(preview.error || 'Add at least one line with a description and price.', 'error'); return; }
    setSaving(true);
    try {
      const payload = { ...form, lines: lines.filter(l => l.description) };
      if (editing) {
        await documentRequest(`/api/bills/${editing.id}`, 'PATCH', { ...payload, action: 'save', expected_version: editing.version });
        toast('Draft updated.', 'success');
      } else {
        await documentRequest('/api/bills', 'POST', payload, idemKey);
        toast('Draft saved. Post it to give it a bill number.', 'success');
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
    try { await documentRequest(`/api/bills/${doc.id}`, 'DELETE'); toast('Draft deleted', 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Alfarooque Purchase Bills', 'فواتير مشتريات الفاروق')}</h1>
        <GlassButton onClick={openNew}>{L('+ New Bill', '+ فاتورة شراء جديدة')}</GlassButton>
      </div>
      <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">{L('Native Alfarooque purchase bills. A draft can be edited; posting assigns the number, posts the payable, VAT, ledger and stock receipt, and locks it. Imported SmartLife purchases are under Purchasing, Purchase Invoices (read-only). Native bills count in dashboard, VAT and report totals only from the approved cutover date.', 'فواتير مشتريات الفاروق الأصلية. يمكن تعديل المسودة؛ الترحيل يمنحها رقماً ويرحّل الذمم الدائنة والضريبة والأستاذ واستلام المخزون ويقفلها. مشتريات سمارت لايف المستوردة موجودة في المشتريات ← فواتير المشتريات (للقراءة فقط). تُحتسب الفواتير الأصلية في لوحة التحكم والضريبة والتقارير فقط من تاريخ التحويل المعتمد.')}{data?.capabilities && !data.capabilities.billPosting ? L(' Posting is switched off: drafts only.', ' الترحيل متوقف: مسودات فقط.') : ''}</div>

      <GlassCard>
        <div className="flex flex-wrap gap-3 mb-4">
          <GlassInput placeholder={L('Search number or vendor…', 'ابحث بالرقم أو المورد…')} value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} className="flex-1" />
          <GlassSelect value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
            <option value="">{L('All Statuses', 'كل الحالات')}</option>
            {STATUSES.map(s => <option key={s} value={s}>{L(s, STATUS_AR[s])}</option>)}
          </GlassSelect>
          <DateFilter value={dateFilter} onChange={v => { setDateFilter(v); setPage(1); }} t={t} lang={lang} />
          <GlassButton variant="secondary" onClick={() => runReport('print')} disabled={!total || !!reportBusy}>{reportBusy === 'print' ? L('Preparing…', 'جارٍ التحضير…') : L('Print', 'طباعة')}</GlassButton>
          <GlassButton variant="secondary" onClick={() => runReport('save')} disabled={!total || !!reportBusy}>{reportBusy === 'save' ? L('Generating…', 'جارٍ الإنشاء…') : L('Download PDF', 'تنزيل PDF')}</GlassButton>
        </div>

        <div className="overflow-x-auto"><table className="w-full text-sm min-w-[40rem]">
          <thead>
            <tr className="border-b border-white/10">
              <GlassTh>{L('Number', 'الرقم')}</GlassTh>
              <GlassTh>{L('Vendor', 'المورد')}</GlassTh>
              <GlassTh>{L('Date', 'التاريخ')}</GlassTh>
              <GlassTh>{L('Due', 'الاستحقاق')}</GlassTh>
              <GlassTh>{L('Total', 'الإجمالي')}</GlassTh>
              <GlassTh>{L('Status', 'الحالة')}</GlassTh>
              <GlassTh></GlassTh>
            </tr>
          </thead>
          <tbody>
            {bills.map(b => (
              <tr key={b.id} className="border-b border-white/5 hover:bg-white/5">
                <GlassTd className="font-mono">{b.bill_number || L('Draft', 'مسودة')}</GlassTd>
                <GlassTd>{b.vendor_name}</GlassTd>
                <GlassTd>{b.bill_date}</GlassTd>
                <GlassTd className="text-slate-400">{b.due_date || '—'}</GlassTd>
                <GlassTd>SAR {fmt(b.total_amount)}</GlassTd>
                <GlassTd><GlassBadge tone={statusTone(b.status)}>{L(b.status, STATUS_AR[b.status] || b.status)}</GlassBadge></GlassTd>
                <GlassTd>
                  <div className="flex gap-1">
                    <Link href={`/bills/${b.id}`}><GlassButton variant="secondary" size="sm">{L('View', 'عرض')}</GlassButton></Link>
                    {b.status === 'Draft' && <GlassButton variant="secondary" size="sm" disabled={busyId === b.id} onClick={() => openEdit(b)}>{L('Edit', 'تعديل')}</GlassButton>}
                    {b.status === 'Draft' && data?.capabilities?.billPosting && <GlassButton variant="secondary" size="sm" disabled={busyId === b.id} onClick={() => issueDoc(b)}>{L('Post', 'ترحيل')}</GlassButton>}
                    {b.status === 'Draft' && <GlassButton variant="danger" size="sm" disabled={busyId === b.id} onClick={() => del(b)}>{L('Delete', 'حذف')}</GlassButton>}
                    {b.status === 'Posted' && <GlassButton variant="secondary" size="sm" disabled={busyId === b.id} onClick={() => cancelDoc(b)}>{L('Reverse', 'عكس')}</GlassButton>}
                  </div>
                </GlassTd>
              </tr>
            ))}
            {!bills.length && (
              <tr><td colSpan={7} className="text-center text-slate-500 py-8">{L('No bills found.', 'لا توجد فواتير شراء.')}</td></tr>
            )}
          </tbody>
        </table></div>

        <ListPagination page={page} pageSize={pageSize} total={total} onPage={setPage} onPageSize={v => { setPageSize(v); setPage(1); }} label="bills" />
      </GlassCard>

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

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

const STATUSES = ['Draft', 'Unpaid', 'Paid', 'Overdue', 'Cancelled', 'Partially Paid'];
const DESTINATIONS = [
  { value: '', label: 'None (expense only)' },
  { value: 'warehouse', label: 'Warehouse — increase Inventory' },
  { value: 'project', label: 'Running Project — assign cost, no inventory change' },
  { value: 'asset', label: 'Company Asset — register Fixed Asset' },
];
function statusTone(s) { return s === 'Paid' ? 'success' : s === 'Overdue' ? 'error' : s === 'Unpaid' ? 'warning' : 'neutral'; }
function fmt(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2 }); }
const emptyLine = () => ({ description: '', qty: 1, unit_price: '', discount_pct: 0, tax_rate: 15, inv_product_id: '', inv_material_id: '' });

export default function BillsPage() {
  const { t, lang } = useLanguage();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('');
  const [dateFilter, setDateFilter] = useState({ preset: 'all', from: null, to: null });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);
  const [showForm, setShowForm] = useState(false);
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
    setItemQuery(m => ({ ...m, [i]: '' }));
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

  async function createBill() {
    if (!hasLines) { toast(preview.error || 'Add at least one line with a description and price.', 'error'); return; }
    setSaving(true);
    try {
      const payload = { ...form, lines: lines.filter(l => l.description) };
      await documentRequest('/api/bills', 'POST', payload, idemKey);
      toast('Draft saved. Issue it to get a bill number.', 'success');
      setShowForm(false);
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
  const issueDoc = doc => { if (confirm('Issue this bill? It gets its number and can no longer be edited.')) act(doc, { action: 'issue' }, 'Bill issued'); };
  const cancelDoc = doc => { const reason = prompt('Reason for cancelling this issued bill:'); if (reason && reason.trim()) act(doc, { action: 'cancel', reason }, 'Bill cancelled'); };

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
        <h1 className="text-2xl font-bold text-white">Bills (Accounts Payable)</h1>
        <GlassButton onClick={() => { setIdemKey(newIdempotencyKey()); setShowForm(true); }}>+ New Bill</GlassButton>
      </div>
      <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">Native Alfarooque purchase bills. A draft can be edited; issuing assigns the number and locks it. Imported SmartLife purchases are under Purchasing, Purchase Invoices (read-only). Native bills are not included in dashboard, VAT or report totals, and no stock or asset is posted, until the cutover is approved.</div>

      <GlassCard>
        <div className="flex gap-3 mb-4">
          <GlassInput placeholder="Search number or vendor…" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} className="flex-1" />
          <GlassSelect value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
            <option value="">All Statuses</option>
            {STATUSES.map(s => <option key={s}>{s}</option>)}
          </GlassSelect>
          <DateFilter value={dateFilter} onChange={v => { setDateFilter(v); setPage(1); }} t={t} lang={lang} />
          <GlassButton variant="secondary" onClick={() => runReport('print')} disabled={!total || !!reportBusy}>{reportBusy === 'print' ? 'Preparing…' : 'Print'}</GlassButton>
          <GlassButton variant="secondary" onClick={() => runReport('save')} disabled={!total || !!reportBusy}>{reportBusy === 'save' ? 'Generating…' : 'Download PDF'}</GlassButton>
        </div>

        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-white/10">
              <GlassTh>Number</GlassTh>
              <GlassTh>Vendor</GlassTh>
              <GlassTh>Date</GlassTh>
              <GlassTh>Due</GlassTh>
              <GlassTh>Total</GlassTh>
              <GlassTh>Status</GlassTh>
              <GlassTh></GlassTh>
            </tr>
          </thead>
          <tbody>
            {bills.map(b => (
              <tr key={b.id} className="border-b border-white/5 hover:bg-white/5">
                <GlassTd className="font-mono">{b.bill_number || 'Draft'}</GlassTd>
                <GlassTd>{b.vendor_name}</GlassTd>
                <GlassTd>{b.bill_date}</GlassTd>
                <GlassTd className="text-slate-400">{b.due_date || '—'}</GlassTd>
                <GlassTd>SAR {fmt(b.total_amount)}</GlassTd>
                <GlassTd><GlassBadge tone={statusTone(b.status)}>{b.status}</GlassBadge></GlassTd>
                <GlassTd>
                  <div className="flex gap-1">
                    <Link href={`/bills/${b.id}`}><GlassButton variant="secondary" size="sm">View</GlassButton></Link>
                    {b.status === 'Draft' && <GlassButton variant="secondary" size="sm" disabled={busyId === b.id} onClick={() => issueDoc(b)}>Issue</GlassButton>}
                    {b.status === 'Draft' && <GlassButton variant="danger" size="sm" disabled={busyId === b.id} onClick={() => del(b)}>Delete</GlassButton>}
                    {b.status === 'Unpaid' && <GlassButton variant="secondary" size="sm" disabled={busyId === b.id} onClick={() => cancelDoc(b)}>Cancel</GlassButton>}
                  </div>
                </GlassTd>
              </tr>
            ))}
            {!bills.length && (
              <tr><td colSpan={7} className="text-center text-slate-500 py-8">No bills found.</td></tr>
            )}
          </tbody>
        </table>

        <ListPagination page={page} pageSize={pageSize} total={total} onPage={setPage} onPageSize={v => { setPageSize(v); setPage(1); }} label="bills" />
      </GlassCard>

      {showForm && (
        <GlassModal title="New Bill" onClose={() => setShowForm(false)} footer={
          <div className="flex gap-2 justify-end">
            <GlassButton variant="secondary" onClick={() => setShowForm(false)}>Cancel</GlassButton>
            <GlassButton onClick={createBill} disabled={saving}>{saving ? 'Saving…' : 'Save draft'}</GlassButton>
          </div>
        }>
          <div className="grid grid-cols-2 gap-4">
            <GlassField label="Vendor Name" required>
              <GlassInput value={form.vendor_name || ''} onChange={e => setForm(f => ({ ...f, vendor_name: e.target.value }))} />
            </GlassField>
            <GlassField label="Vendor Email">
              <GlassInput type="email" value={form.vendor_email || ''} onChange={e => setForm(f => ({ ...f, vendor_email: e.target.value }))} />
            </GlassField>
            <GlassField label="Supplier VAT Number">
              <GlassInput value={form.vendor_vat_number || ''} onChange={e => setForm(f => ({ ...f, vendor_vat_number: e.target.value }))} dir="ltr" />
            </GlassField>
            <GlassField label="Bill Date">
              <GlassInput type="date" value={form.bill_date || ''} onChange={e => setForm(f => ({ ...f, bill_date: e.target.value }))} />
            </GlassField>
            <GlassField label="Due Date">
              <GlassInput type="date" value={form.due_date || ''} onChange={e => setForm(f => ({ ...f, due_date: e.target.value }))} />
            </GlassField>
            <GlassField label="Currency">
              <GlassSelect value={form.currency || 'SAR'} onChange={e => setForm(f => ({ ...f, currency: e.target.value }))}>
                <option>SAR</option><option>USD</option><option>EUR</option><option>AED</option>
              </GlassSelect>
            </GlassField>
          </div>

          <div className="mt-4 pt-4 border-t border-white/10">
            <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Purchase Destination</span>
            <div className="grid grid-cols-2 gap-4 mt-2">
              <GlassField label="Destination">
                <GlassSelect value={form.destination_type || ''} onChange={e => setForm(f => ({ ...f, destination_type: e.target.value }))}>
                  {DESTINATIONS.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
                </GlassSelect>
              </GlassField>
              {form.destination_type === 'warehouse' && (
                <GlassField label="Warehouse" required>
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
              <span className="text-xs font-semibold text-slate-400 uppercase tracking-wide">Line Items</span>
              <GlassButton variant="secondary" size="sm" onClick={addLine}>+ Add Line</GlassButton>
            </div>
            <div className="space-y-2">
              {lines.map((l, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center relative">
                  <div className="col-span-4">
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
                  <div className="col-span-2"><GlassInput type="number" placeholder="Qty" value={l.qty} onChange={e => updateLine(i, { qty: e.target.value })} /></div>
                  <div className="col-span-2"><GlassInput type="number" placeholder="Unit Price" value={l.unit_price} onChange={e => updateLine(i, { unit_price: e.target.value })} /></div>
                  <div className="col-span-1"><GlassInput type="number" placeholder="Disc %" value={l.discount_pct} onChange={e => updateLine(i, { discount_pct: e.target.value })} dir="ltr" /></div>
                  <div className="col-span-2"><GlassInput type="number" placeholder="Tax %" value={l.tax_rate} onChange={e => updateLine(i, { tax_rate: e.target.value })} dir="ltr" /></div>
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

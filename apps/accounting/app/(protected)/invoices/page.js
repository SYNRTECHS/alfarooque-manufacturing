'use client';

import { useEffect, useMemo, useState } from 'react';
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


function statusTone(s) { return s === 'Paid' ? 'success' : s === 'Overdue' || s === 'Reversed' || s === 'Cancelled' ? 'error' : s === 'Posted' || s === 'Partially Paid' || s === 'Sent' || s === 'Unpaid' ? 'info' : 'neutral'; }
function fmt(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2 }); }
const emptyLine = () => ({ description: '', qty: 1, unit_price: '', discount_pct: 0, tax_rate: 15, inv_product_id: '' });

export default function InvoicesPage() {
  const { t, lang } = useLanguage();
  const L = (en, ar) => (lang === 'ar' ? ar : en);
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
  const [editing, setEditing] = useState(null);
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
  const { data, refresh } = useLiveData(`/api/invoices?${params}`, 15000);
  const invoices = data?.invoices || [];
  const total = Number(data?.total) || 0;

  /* Reuses the same shared A4 report engine as VAT/Purchase Requests/
     Inventory — no second PDF renderer. The list itself is server-paginated,
     so the report walks every page (500 at a time, the API's cap) under the
     currently active search/status/date filters rather than only exporting
     the visible page. */
  async function fetchAllInvoices() {
    const all = [];
    for (let p = 1, guard = 0; guard < 100; guard += 1) {
      const qp = new URLSearchParams(params); qp.set('page', String(p)); qp.set('pageSize', '500');
      const res = await fetch(`/api/invoices?${qp}`, { credentials: 'same-origin' });
      const body = await res.json().catch(() => ({}));
      const batch = Array.isArray(body.invoices) ? body.invoices : [];
      all.push(...batch);
      if (!batch.length || batch.length < 500 || all.length >= Number(body.total || 0)) break;
      p += 1;
    }
    return all;
  }

  async function runReport(action) {
    setReportBusy(action);
    try {
      const all = await fetchAllInvoices();
      await exportReportPdf({
        title: 'Invoices Report' + (status ? ` — ${status}` : '') + (dateFilter.preset !== 'all' ? ` — Period: ${dateFilterLabel(dateFilter, t, lang)}` : '') + (search.trim() ? ` — Search: "${search.trim()}"` : ''),
        columns: [
          { key: 'invoice_number', header: 'Number' }, { key: 'customer_name', header: 'Customer' },
          { key: 'invoice_date', header: 'Date' }, { key: 'due_date', header: 'Due' },
          { key: 'totalText', header: 'Total' }, { key: 'status', header: 'Status' },
        ],
        rows: all.map(inv => ({ ...inv, invoice_number: inv.invoice_number || String(inv.id).slice(0, 8), due_date: inv.due_date || '—', totalText: `SAR ${fmt(inv.total_amount)}` })),
        totals: [['Invoices exported', String(all.length)]],
        fileName: 'invoices-report.pdf', action,
      });
    } catch (e) { toast(e.message || 'Could not generate report.', 'error'); }
    finally { setReportBusy(''); }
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
    if (!hasLines) { toast(preview.error || 'Add at least one line with a description and price.', 'error'); return; }
    setSaving(true);
    try {
      const payload = { ...form, lines: lines.filter(l => l.description) };
      if (editing) {
        await documentRequest(`/api/invoices/${editing.id}`, 'PATCH', { ...payload, action: 'save', expected_version: editing.version });
        toast('Draft updated.', 'success');
      } else {
        await documentRequest('/api/invoices', 'POST', payload, idemKey);
        toast('Draft saved. Post it to give it an invoice number.', 'success');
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
    try { await documentRequest(`/api/invoices/${doc.id}`, 'DELETE'); toast('Draft deleted', 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusyId(''); refresh(); }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-[color:var(--tx)]">{L('Alfarooque Sales Invoices', 'فواتير مبيعات الفاروق')}</h1>
        <GlassButton onClick={openNew}>{L('+ New Invoice', '+ فاتورة جديدة')}</GlassButton>
      </div>
      <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-[color:var(--tx-3)]">{L('Native Alfarooque invoices. A draft can be edited; posting assigns the number, posts the ledger and stock, and locks it. Imported SmartLife invoices are under Sales, Sales Invoices (read-only). Native invoices count in dashboard, VAT and report totals only from the approved cutover date.', 'فواتير الفاروق الأصلية. يمكن تعديل المسودة؛ الترحيل يمنحها رقماً ويرحّلها إلى الأستاذ والمخزون ويقفلها. فواتير سمارت لايف المستوردة موجودة في المبيعات ← فواتير المبيعات (للقراءة فقط). تُحتسب الفواتير الأصلية في لوحة التحكم والضريبة والتقارير فقط من تاريخ التحويل المعتمد.')}{data?.capabilities && !data.capabilities.invoicePosting ? L(' Posting is switched off (ZATCA Phase 2 is not implemented here): drafts only.', ' الترحيل متوقف (المرحلة الثانية من فاتورة غير منفذة هنا): مسودات فقط.') : ''}</div>

      <GlassCard>
        <div className="flex flex-wrap gap-3 mb-4">
          <GlassInput placeholder={L('Search number or customer…', 'ابحث بالرقم أو العميل…')} value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} className="flex-1" />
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
              <GlassTh>{L('Customer', 'العميل')}</GlassTh>
              <GlassTh>{L('Date', 'التاريخ')}</GlassTh>
              <GlassTh>{L('Due', 'الاستحقاق')}</GlassTh>
              <GlassTh>{L('Total', 'الإجمالي')}</GlassTh>
              <GlassTh>{L('Status', 'الحالة')}</GlassTh>
              <GlassTh></GlassTh>
            </tr>
          </thead>
          <tbody>
            {invoices.map(inv => (
              <tr key={inv.id} className="border-b border-white/5 hover:bg-white/5">
                <GlassTd className="font-mono">{inv.invoice_number || L('Draft', 'مسودة')}</GlassTd>
                <GlassTd>{inv.customer_name}</GlassTd>
                <GlassTd>{inv.invoice_date}</GlassTd>
                <GlassTd className="text-slate-400">{inv.due_date || '—'}</GlassTd>
                <GlassTd>SAR {fmt(inv.total_amount)}</GlassTd>
                <GlassTd><GlassBadge tone={statusTone(inv.status)}>{L(inv.status, STATUS_AR[inv.status] || inv.status)}</GlassBadge></GlassTd>
                <GlassTd>
                  <div className="flex gap-1 flex-wrap">
                    <Link href={`/invoices/${inv.id}`}><GlassButton variant="secondary" size="sm">{L('View', 'عرض')}</GlassButton></Link>
                    {inv.status === 'Draft' && <GlassButton variant="secondary" size="sm" disabled={busyId === inv.id} onClick={() => openEdit(inv)}>{L('Edit', 'تعديل')}</GlassButton>}
                    {inv.status === 'Draft' && data?.capabilities?.invoicePosting && <GlassButton variant="secondary" size="sm" disabled={busyId === inv.id} onClick={() => issueDoc(inv)}>{L('Post', 'ترحيل')}</GlassButton>}
                    {inv.status === 'Draft' && <GlassButton variant="danger" size="sm" disabled={busyId === inv.id} onClick={() => del(inv)}>{L('Delete', 'حذف')}</GlassButton>}
                    {inv.status === 'Posted' && <GlassButton variant="secondary" size="sm" disabled={busyId === inv.id} onClick={() => cancelDoc(inv)}>{L('Credit note', 'إشعار دائن')}</GlassButton>}
                  </div>
                </GlassTd>
              </tr>
            ))}
            {!invoices.length && (
              <tr><td colSpan={7} className="text-center text-slate-500 py-8">{L('No invoices found.', 'لا توجد فواتير.')}</td></tr>
            )}
          </tbody>
        </table></div>

        <ListPagination page={page} pageSize={pageSize} total={total} onPage={setPage} onPageSize={v => { setPageSize(v); setPage(1); }} label="invoices" />
      </GlassCard>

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

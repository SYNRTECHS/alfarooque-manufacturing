'use client';

import { useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useLiveData } from '@/lib/useLiveData';
import { documentRequest } from '@/lib/documentActions';
import { GlassCard, GlassBadge, GlassButton, toast } from '@/components/glass';

function fmt(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2 }); }
function statusTone(s) { return s === 'Paid' ? 'success' : s === 'Overdue' ? 'error' : s === 'Sent' ? 'info' : s === 'Cancelled' ? 'error' : 'neutral'; }

export default function InvoiceDetailPage() {
  const { id } = useParams();
  const router = useRouter();
  const { data, loading, refresh } = useLiveData(`/api/invoices/${id}`, 0);
  const [qrDataUrl, setQrDataUrl] = useState(null);
  const [busy, setBusy] = useState(false);
  const status = data?.invoice?.status;

  useEffect(() => {
    if (!id || !status || status === 'Draft') { setQrDataUrl(null); return; }
    fetch(`/api/invoices/${id}/qr`, { credentials: 'same-origin' })
      .then(r => r.ok ? r.json() : null)
      .then(d => d && setQrDataUrl(d.dataUrl))
      .catch(() => {});
  }, [id, status]);

  if (loading) return <div className="text-center text-slate-400 py-12">Loading…</div>;
  if (!data || !data.invoice) return <div className="text-center text-slate-400 py-12">Invoice not found.</div>;

  const { invoice, lines } = data;
  const isDraft = invoice.status === 'Draft';
  const isCancelled = invoice.status === 'Cancelled';

  async function run(body, ok) {
    setBusy(true);
    try { await documentRequest(`/api/invoices/${id}`, 'PATCH', { ...body, expected_version: invoice.version }); toast(ok, 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); refresh(); }
  }
  const issue = () => { if (confirm('Issue this invoice? It gets its number and can no longer be edited.')) run({ action: 'issue' }, 'Invoice issued'); };
  const cancelInvoice = () => { const reason = prompt('Reason for cancelling this issued invoice:'); if (reason && reason.trim()) run({ action: 'cancel', reason }, 'Invoice cancelled'); };

  async function del() {
    if (!confirm('Delete this draft invoice?')) return;
    setBusy(true);
    try { await documentRequest(`/api/invoices/${id}`, 'DELETE'); toast('Draft deleted', 'success'); router.push('/invoices'); }
    catch (e) { toast(e.message, 'error'); setBusy(false); }
  }

  return (
    <div className="space-y-4 print:text-black">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-3">
          <Link href="/invoices"><GlassButton variant="secondary" size="sm">← Back</GlassButton></Link>
          <h1 className="text-2xl font-bold text-white">{invoice.invoice_number || 'Draft invoice'}</h1>
          <GlassBadge tone={statusTone(invoice.status)}>{invoice.status}</GlassBadge>
          <GlassBadge tone="neutral">Native · Alfarooque</GlassBadge>
        </div>
        <div className="flex flex-wrap gap-2">
          {isDraft && <GlassButton onClick={issue} disabled={busy}>Issue</GlassButton>}
          {invoice.status === 'Sent' && <GlassButton variant="secondary" onClick={cancelInvoice} disabled={busy}>Cancel invoice</GlassButton>}
          <GlassButton variant="secondary" onClick={() => window.print()}>Print / PDF</GlassButton>
          {isDraft && <GlassButton variant="danger" onClick={del} disabled={busy}>Delete draft</GlassButton>}
        </div>
      </div>

      {isDraft && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-200 print:border-black print:bg-white print:text-black">
          DRAFT — not a tax invoice. It has no number yet and is not counted in any total.
        </div>
      )}
      {isCancelled && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200 print:border-black print:bg-white print:text-black">
          CANCELLED{invoice.cancelled_at ? ` on ${String(invoice.cancelled_at).slice(0, 10)}` : ''}{invoice.cancel_reason ? ` — ${invoice.cancel_reason}` : ''}. The number {invoice.invoice_number} is kept and is not reused.
        </div>
      )}

      <GlassCard>
        <div className="grid grid-cols-1 gap-6 text-sm sm:grid-cols-2">
          <div>
            <p className="text-slate-400">Bill To</p>
            <p className="text-white font-semibold">{invoice.customer_name}</p>
            {invoice.customer_vat_number && <p className="text-slate-400" dir="ltr">VAT No. {invoice.customer_vat_number}</p>}
            {invoice.customer_email && <p className="text-slate-400">{invoice.customer_email}</p>}
            {invoice.customer_address && <p className="text-slate-400">{invoice.customer_address}</p>}
          </div>
          <div className="sm:text-end">
            <p className="text-slate-400">Invoice Date: <span className="text-white" dir="ltr">{invoice.invoice_date}</span></p>
            <p className="text-slate-400">Due Date: <span className="text-white" dir="ltr">{invoice.due_date || '—'}</span></p>
            <p className="text-slate-400">Currency: <span className="text-white">{invoice.currency}</span></p>
          </div>
        </div>
      </GlassCard>

      <GlassCard>
        <h3 className="text-sm font-semibold text-slate-300 mb-3">Line Items</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-white/10 text-slate-400">
                <th className="text-start py-2">Description</th>
                <th className="text-end py-2">Qty</th>
                <th className="text-end py-2">Unit Price</th>
                <th className="text-end py-2">Disc %</th>
                <th className="text-end py-2">Net</th>
                <th className="text-end py-2">Tax %</th>
                <th className="text-end py-2">Tax</th>
                <th className="text-end py-2">Line Total</th>
              </tr>
            </thead>
            <tbody>
              {lines.map(l => (
                <tr key={l.id} className="border-b border-white/5">
                  <td className="py-2 text-white">{l.description}</td>
                  <td className="py-2 text-end" dir="ltr">{Number(l.qty)}</td>
                  <td className="py-2 text-end" dir="ltr">{fmt(l.unit_price)}</td>
                  <td className="py-2 text-end" dir="ltr">{Number(l.discount_pct || 0)}%</td>
                  <td className="py-2 text-end" dir="ltr">{fmt(l.line_net ?? Number(l.line_total) - Number(l.line_tax || 0))}</td>
                  <td className="py-2 text-end" dir="ltr">{Number(l.tax_rate)}%</td>
                  <td className="py-2 text-end" dir="ltr">{fmt(l.line_tax)}</td>
                  <td className="py-2 text-end font-semibold" dir="ltr">{fmt(l.line_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex flex-wrap justify-between items-end gap-4 mt-4 pt-4 border-t border-white/10">
          {qrDataUrl ? (
            <div className="text-center">
              <img src={qrDataUrl} alt="ZATCA Phase 1 QR" width={110} height={110} className="rounded bg-white p-1" />
              <p className="text-[10px] text-slate-500 mt-1">ZATCA Phase 1 QR only. Not cleared or reported to ZATCA by this app.</p>
            </div>
          ) : <div />}
          <div className="w-64 space-y-1 text-sm" dir="ltr">
            <div className="flex justify-between"><span className="text-slate-400">Subtotal</span><span className="text-white">{invoice.currency} {fmt(invoice.subtotal)}</span></div>
            {Number(invoice.discount_amount) > 0 && <div className="flex justify-between"><span className="text-slate-400">Discount applied</span><span className="text-white">{invoice.currency} {fmt(invoice.discount_amount)}</span></div>}
            <div className="flex justify-between"><span className="text-slate-400">VAT</span><span className="text-white">{invoice.currency} {fmt(invoice.tax_amount)}</span></div>
            <div className="flex justify-between text-base font-bold"><span className="text-white">Total</span><span className="text-cyan-400">{invoice.currency} {fmt(invoice.total_amount)}</span></div>
          </div>
        </div>
        {invoice.notes && <p className="mt-4 text-slate-400 text-sm">{invoice.notes}</p>}
      </GlassCard>
    </div>
  );
}

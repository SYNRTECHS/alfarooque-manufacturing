'use client';

import { useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import Link from 'next/link';
import { useLiveData } from '@/lib/useLiveData';
import { documentRequest } from '@/lib/documentActions';
import { GlassCard, GlassBadge, GlassButton, toast } from '@/components/glass';

function fmt(n) { return Number(n || 0).toLocaleString('en-SA', { minimumFractionDigits: 2 }); }
function statusTone(s) { return s === 'Paid' ? 'success' : s === 'Overdue' ? 'error' : s === 'Unpaid' ? 'info' : s === 'Cancelled' ? 'error' : 'neutral'; }

export default function BillDetailPage() {
  const { id } = useParams();
  const router = useRouter();
  const { data, loading, refresh } = useLiveData(`/api/bills/${id}`, 0);
  const [busy, setBusy] = useState(false);

  if (loading) return <div className="text-center text-slate-400 py-12">Loading…</div>;
  if (!data || !data.bill) return <div className="text-center text-slate-400 py-12">Bill not found.</div>;

  const { bill, lines } = data;
  const isDraft = bill.status === 'Draft';

  async function run(body, ok) {
    setBusy(true);
    try { await documentRequest(`/api/bills/${id}`, 'PATCH', { ...body, expected_version: bill.version }); toast(ok, 'success'); }
    catch (e) { toast(e.message, 'error'); }
    finally { setBusy(false); refresh(); }
  }
  const issue = () => { if (confirm('Issue this bill? It gets its number and can no longer be edited.')) run({ action: 'issue' }, 'Bill issued'); };
  const cancelBill = () => { const reason = prompt('Reason for cancelling this issued bill:'); if (reason && reason.trim()) run({ action: 'cancel', reason }, 'Bill cancelled'); };

  async function del() {
    if (!confirm('Delete this draft bill?')) return;
    setBusy(true);
    try { await documentRequest(`/api/bills/${id}`, 'DELETE'); toast('Draft deleted', 'success'); router.push('/bills'); }
    catch (e) { toast(e.message, 'error'); setBusy(false); }
  }

  return (
    <div className="space-y-4 print:text-black">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-3">
          <Link href="/bills"><GlassButton variant="secondary" size="sm">← Back</GlassButton></Link>
          <h1 className="text-2xl font-bold text-white">{bill.bill_number || 'Draft bill'}</h1>
          <GlassBadge tone={statusTone(bill.status)}>{bill.status}</GlassBadge>
          <GlassBadge tone="neutral">Native · Alfarooque</GlassBadge>
        </div>
        <div className="flex flex-wrap gap-2">
          {isDraft && <GlassButton onClick={issue} disabled={busy}>Issue</GlassButton>}
          {bill.status === 'Unpaid' && <GlassButton variant="secondary" onClick={cancelBill} disabled={busy}>Cancel bill</GlassButton>}
          <GlassButton variant="secondary" onClick={() => window.print()}>Print / PDF</GlassButton>
          {isDraft && <GlassButton variant="danger" onClick={del} disabled={busy}>Delete draft</GlassButton>}
        </div>
      </div>

      {isDraft && (
        <div className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-200 print:border-black print:bg-white print:text-black">
          DRAFT — no number yet and not counted in any total.
        </div>
      )}
      {bill.status === 'Cancelled' && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-200 print:border-black print:bg-white print:text-black">
          CANCELLED{bill.cancel_reason ? ` — ${bill.cancel_reason}` : ''}. The number {bill.bill_number} is kept and is not reused.
        </div>
      )}
      {bill.status === 'Unpaid' && bill.destination_type && (
        <div className="rounded-xl border border-[color:var(--bd)] p-3 text-xs text-slate-400 print:hidden">
          Destination recorded: {bill.destination_type}. No stock receipt or asset is posted yet; that stays switched off until the cutover is approved.
        </div>
      )}

      <GlassCard>
        <div className="grid grid-cols-1 gap-6 text-sm sm:grid-cols-2">
          <div>
            <p className="text-slate-400">Vendor</p>
            <p className="text-white font-semibold">{bill.vendor_name}</p>
            {bill.vendor_vat_number && <p className="text-slate-400" dir="ltr">VAT No. {bill.vendor_vat_number}</p>}
            {bill.vendor_email && <p className="text-slate-400">{bill.vendor_email}</p>}
            {bill.vendor_address && <p className="text-slate-400">{bill.vendor_address}</p>}
          </div>
          <div className="sm:text-end">
            <p className="text-slate-400">Bill Date: <span className="text-white" dir="ltr">{bill.bill_date}</span></p>
            <p className="text-slate-400">Due Date: <span className="text-white" dir="ltr">{bill.due_date || '—'}</span></p>
            <p className="text-slate-400">Currency: <span className="text-white">{bill.currency}</span></p>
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

        <div className="flex justify-end mt-4 pt-4 border-t border-white/10">
          <div className="w-64 space-y-1 text-sm" dir="ltr">
            <div className="flex justify-between"><span className="text-slate-400">Subtotal</span><span className="text-white">{bill.currency} {fmt(bill.subtotal)}</span></div>
            {Number(bill.discount_amount) > 0 && <div className="flex justify-between"><span className="text-slate-400">Discount applied</span><span className="text-white">{bill.currency} {fmt(bill.discount_amount)}</span></div>}
            <div className="flex justify-between"><span className="text-slate-400">VAT</span><span className="text-white">{bill.currency} {fmt(bill.tax_amount)}</span></div>
            <div className="flex justify-between text-base font-bold"><span className="text-white">Total</span><span className="text-cyan-400">{bill.currency} {fmt(bill.total_amount)}</span></div>
          </div>
        </div>
        {bill.notes && <p className="mt-4 text-slate-400 text-sm">{bill.notes}</p>}
      </GlassCard>
    </div>
  );
}

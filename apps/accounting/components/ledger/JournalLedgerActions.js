'use client';

/* The ledger-core actions of a manual journal voucher, shown on its detail page (components/VoucherDetail.js):
   approval of a draft (v32 acc_journal_approvals: valid for the version approved, any edit makes it stale) and, once
   posted, the link to the full journal entry (copy, correct, print, PDF, Excel are there). */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { GlassCard, GlassBadge, GlassButton, toast } from '@/components/glass';
import { voucherRequest, errorText } from '@/lib/voucherClient';
import { entryHref } from '@/lib/ledgerCore';

export default function JournalLedgerActions({ voucher, perm, lang }) {
  const L = (en, ar) => (lang === 'ar' ? ar : en);
  const [approval, setApproval] = useState(undefined);
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    voucherRequest(`/api/journal-entries/${voucher.id}/approve`).then(r => setApproval(r.approval)).catch(() => setApproval(null));
  }, [voucher.id]);
  useEffect(() => { load(); }, [load, voucher.version]);

  async function approve() {
    setBusy(true);
    try { await voucherRequest(`/api/journal-entries/${voucher.id}/approve`, 'POST', { expected_version: voucher.version }); toast(L('Approved.', 'تم الاعتماد.'), 'success'); load(); }
    catch (e) { toast(errorText(e, lang), 'error'); } finally { setBusy(false); }
  }
  /* the server says whether the approval belongs to the version that is (or was) posted */
  const current = !!(approval && approval.valid);
  return (
    <GlassCard pad>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[color:var(--tx-3)]">{L('Approval', 'الاعتماد')}:</span>
          {approval === undefined ? <span className="text-[color:var(--tx-4)]">…</span>
            : current ? <GlassBadge tone="emerald">{L('Approved', 'معتمد')}{approval.approved_by_email ? ` — ${approval.approved_by_email}` : ''}</GlassBadge>
            : approval ? <GlassBadge tone="amber">{L('Changed after approval', 'تغيّر بعد الاعتماد')}</GlassBadge>
            : <GlassBadge tone="slate">{L('Not approved', 'غير معتمد')}</GlassBadge>}
          {approval && approval.approved_at && <span dir="ltr" className="text-xs text-[color:var(--tx-4)]">{String(approval.approved_at).replace('T', ' ').slice(0, 16)}</span>}
        </div>
        <div className="flex flex-wrap gap-2">
          {voucher.status === 'Draft' && perm.post && !current && <GlassButton size="sm" variant="secondary" loading={busy} onClick={approve}>{L('Approve', 'اعتماد')}</GlassButton>}
          {voucher.journal_entry_id && <Link href={entryHref('native', voucher.journal_entry_id)}><GlassButton size="sm" variant="secondary">{L('Journal entry', 'القيد')}</GlassButton></Link>}
        </div>
      </div>
    </GlassCard>
  );
}

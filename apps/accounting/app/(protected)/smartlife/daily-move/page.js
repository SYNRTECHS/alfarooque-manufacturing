'use client';

/* Daily Move is the journal book now (components/ledger/LedgerEntryList.js, every posted entry before and after the
   cutover). middleware.js redirects this route on the server (NATIVE_REDIRECTS); this page does the same in the
   browser for a navigation that reaches it without the middleware, keeping the period and search. */

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

export default function DailyMoveRedirect() {
  const router = useRouter();
  useEffect(() => {
    const from = new URLSearchParams(window.location.search);
    const kept = new URLSearchParams();
    for (const key of ['from', 'to', 'q']) if (from.get(key)) kept.set(key, from.get(key));
    router.replace(`/journal-entries/ledger${kept.toString() ? `?${kept}` : ''}`);
  }, [router]);
  return <p className="p-6 text-sm text-[color:var(--tx-3)]" role="status">Opening the journal book… / جارٍ فتح دفتر اليومية…</p>;
}

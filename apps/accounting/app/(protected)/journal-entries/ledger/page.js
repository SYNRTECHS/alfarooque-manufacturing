'use client';

/* Journal book: every posted entry, before and after the cutover (components/ledger/LedgerEntryList.js). */

import { Suspense } from 'react';
import LedgerEntryList from '@/components/ledger/LedgerEntryList';

export default function JournalBookPage() {
  return <Suspense fallback={null}><LedgerEntryList /></Suspense>;
}

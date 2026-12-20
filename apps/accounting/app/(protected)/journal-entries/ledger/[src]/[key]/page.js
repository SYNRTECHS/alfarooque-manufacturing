'use client';

/* One journal entry in full, native or SmartLife-era (components/ledger/LedgerEntryDetail.js). */

import { useParams } from 'next/navigation';
import LedgerEntryDetail from '@/components/ledger/LedgerEntryDetail';

export default function LedgerEntryPage() {
  const { src, key } = useParams();
  return <LedgerEntryDetail src={String(src || '')} entryKey={decodeURIComponent(String(key || ''))} />;
}

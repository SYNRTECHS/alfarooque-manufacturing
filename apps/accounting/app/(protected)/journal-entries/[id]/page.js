'use client';

/* One manual journal entry with its lifecycle actions (components/VoucherDetail.js). */

import { useParams } from 'next/navigation';
import VoucherDetail from '@/components/VoucherDetail';

export default function JournalEntryDetailPage() {
  const { id } = useParams();
  return <VoucherDetail kind="journal" id={String(id || '')} />;
}

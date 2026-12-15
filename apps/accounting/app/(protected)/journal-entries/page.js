'use client';

/* Journal Entries: manual journal entries kept in this application's books (components/VoucherList.js,
   /api/journal-entries). The legacy page that listed every ledger entry and offered direct writes was replaced with
   them; the ledger itself is read through Books Reports. */

import VoucherList from '@/components/VoucherList';

export default function JournalEntriesPage() {
  return <VoucherList kind="journal" />;
}

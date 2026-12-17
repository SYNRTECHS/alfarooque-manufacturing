'use client';

/* Chart of accounts: tree and table views with balances, search, branch filter and audited maintenance
   (components/ledger/ChartOfAccounts.js, supabase/acc-schema-v32-ledger-core.sql). Replaces the retired page that wrote
   straight to the table. */

import ChartOfAccounts from '@/components/ledger/ChartOfAccounts';

export default function ChartOfAccountsPage() {
  return <ChartOfAccounts />;
}

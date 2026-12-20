'use client';

/* Account balances: every account with its balance, as of a date, by branch (the chart's figures under the Account
   Balances module; components/ledger/ChartOfAccounts.js in balances mode). Replaces the old balances snapshot page. */

import ChartOfAccounts from '@/components/ledger/ChartOfAccounts';

export default function AccountBalancesPage() {
  return <ChartOfAccounts mode="balances" />;
}

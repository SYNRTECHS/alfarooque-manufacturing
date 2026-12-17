'use client';

/* Account statement over the SmartLife-era ledger and the native books (components/ledger/AccountStatement.js). */

import { Suspense } from 'react';
import AccountStatement from '@/components/ledger/AccountStatement';

export default function AccountStatementPage() {
  return <Suspense fallback={null}><AccountStatement /></Suspense>;
}

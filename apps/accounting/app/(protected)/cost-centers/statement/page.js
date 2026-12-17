'use client';

/* Cost-centre statement with profit and loss (components/ledger/CostCenterStatement.js). */

import { Suspense } from 'react';
import CostCenterStatement from '@/components/ledger/CostCenterStatement';

export default function CostCenterStatementPage() {
  return <Suspense fallback={null}><CostCenterStatement /></Suspense>;
}

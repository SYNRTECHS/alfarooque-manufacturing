'use client';

/* One expense with its lifecycle actions (components/VoucherDetail.js). */

import { useParams } from 'next/navigation';
import VoucherDetail from '@/components/VoucherDetail';

export default function ExpenseDetailPage() {
  const { id } = useParams();
  return <VoucherDetail kind="expense" id={String(id || '')} />;
}

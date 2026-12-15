'use client';

/* One receipt voucher with its lifecycle actions (components/VoucherDetail.js). */

import { useParams } from 'next/navigation';
import VoucherDetail from '@/components/VoucherDetail';

export default function ReceiptVoucherDetailPage() {
  const { id } = useParams();
  return <VoucherDetail kind="receipt" id={String(id || '')} />;
}

'use client';

/* One payment voucher with its lifecycle actions (components/VoucherDetail.js). */

import { useParams } from 'next/navigation';
import VoucherDetail from '@/components/VoucherDetail';

export default function PaymentVoucherDetailPage() {
  const { id } = useParams();
  return <VoucherDetail kind="payment" id={String(id || '')} />;
}

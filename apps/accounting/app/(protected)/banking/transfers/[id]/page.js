'use client';

/* One transfer with its lifecycle actions (components/VoucherDetail.js). */

import { useParams } from 'next/navigation';
import VoucherDetail from '@/components/VoucherDetail';

export default function TransferDetailPage() {
  const { id } = useParams();
  return <VoucherDetail kind="transfer" id={String(id || '')} />;
}

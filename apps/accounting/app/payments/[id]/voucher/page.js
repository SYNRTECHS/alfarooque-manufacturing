'use client';

/* The printable payment voucher. Outside the (protected) route group on purpose, like the other print pages: no
   application shell is mounted, so the sheet prints alone. The session is still required (middleware matches the URL
   path) and the voucher API checks View on the module itself. Sheet: components/PaymentVoucher.js. */

import { useParams } from 'next/navigation';
import PaymentVoucher from '@/components/PaymentVoucher';

export default function PaymentVoucherPrintPage() {
  const { id } = useParams();
  return <PaymentVoucher api={`/api/payments/${encodeURIComponent(id)}/voucher`} backHref={`/payments/${encodeURIComponent(id)}`} />;
}

'use client';

/* The printable transfer voucher. Outside the (protected) route group on purpose, like the other print pages: no
   application shell is mounted, so the sheet prints alone. The session is still required (middleware matches the URL
   path) and the voucher API checks View on Account Balances itself. Sheet: components/PaymentVoucher.js. */

import { useParams } from 'next/navigation';
import PaymentVoucher from '@/components/PaymentVoucher';

export default function TransferVoucherPrintPage() {
  const { id } = useParams();
  return <PaymentVoucher api={`/api/banking/transfers/${encodeURIComponent(id)}/voucher`} backHref={`/banking/transfers/${encodeURIComponent(id)}`} />;
}

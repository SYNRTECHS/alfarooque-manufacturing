'use client';

/* The printable expense voucher. Outside the (protected) route group on purpose, like the other print pages: no
   application shell is mounted, so the sheet prints alone. The session is still required (middleware matches the URL
   path) and the voucher API checks View on Expenses itself. Sheet: components/PaymentVoucher.js. */

import { useParams } from 'next/navigation';
import PaymentVoucher from '@/components/PaymentVoucher';

export default function ExpenseVoucherPrintPage() {
  const { id } = useParams();
  return <PaymentVoucher api={`/api/expenses/${encodeURIComponent(id)}/voucher`} backHref={`/expenses/${encodeURIComponent(id)}`} />;
}

'use client';

/* Voucher of one receipt or refund of a native sales invoice. Outside the (protected) route group on purpose, like
   the other print pages: no application shell is mounted, so the sheet prints alone. The session is still required
   (middleware matches the URL path) and the voucher API checks View on the module itself.
   Sheet: components/PaymentVoucher.js. */

import { useParams } from 'next/navigation';
import PaymentVoucher from '@/components/PaymentVoucher';

export default function InvoicePaymentVoucherPage() {
  const { id, paymentId } = useParams();
  return <PaymentVoucher api={`/api/invoices/${encodeURIComponent(id)}/payments/${encodeURIComponent(paymentId)}/voucher`} backHref={`/invoices/${encodeURIComponent(id)}`} />;
}

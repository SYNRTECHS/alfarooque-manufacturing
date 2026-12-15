'use client';

/* Payment Vouchers: vouchers kept in this application's books (components/VoucherList.js, /api/payments). */

import VoucherList from '@/components/VoucherList';

export default function PaymentVouchersPage() {
  return <VoucherList kind="payment" />;
}

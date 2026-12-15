'use client';

/* Receipt Vouchers: vouchers kept in this application's books (components/VoucherList.js, /api/receipts). */

import VoucherList from '@/components/VoucherList';

export default function ReceiptVouchersPage() {
  return <VoucherList kind="receipt" />;
}

'use client';

/* Transfers between cash and bank accounts (components/VoucherList.js, /api/banking/transfers). */

import VoucherList from '@/components/VoucherList';

export default function TransfersPage() {
  return <VoucherList kind="transfer" />;
}

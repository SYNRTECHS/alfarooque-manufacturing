'use client';

/* Expenses: expense vouchers kept in this application's books (components/VoucherList.js, /api/expenses). The legacy
   page that wrote the old expenses table directly was replaced with them. */

import VoucherList from '@/components/VoucherList';

export default function ExpensesPage() {
  return <VoucherList kind="expense" />;
}

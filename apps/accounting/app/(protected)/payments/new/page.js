'use client';

/* New payment voucher (and edit a draft with ?edit=<id>): a full page, not a popup (components/VoucherEditor.js). */

import VoucherEditor from '@/components/VoucherEditor';

export default function NewPaymentVoucherPage() {
  return <VoucherEditor kind="payment" />;
}

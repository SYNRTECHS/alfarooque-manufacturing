'use client';

import DocumentEditor from '@/components/DocumentEditor';

/* Add Purchase Invoice (and edit a draft with ?edit=<id>): a full page, not a popup. */
export default function NewPurchaseInvoicePage() {
  return <DocumentEditor kind="bill" />;
}

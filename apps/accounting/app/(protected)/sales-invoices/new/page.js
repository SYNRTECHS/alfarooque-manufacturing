'use client';

import DocumentEditor from '@/components/DocumentEditor';

/* Add Sales Invoice (and edit a draft with ?edit=<id>): a full page, not a popup. */
export default function NewSalesInvoicePage() {
  return <DocumentEditor kind="invoice" />;
}

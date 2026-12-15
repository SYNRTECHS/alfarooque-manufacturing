'use client';

/* New transfer (and edit a draft with ?edit=<id>): a full page, not a popup (components/TransferEditor.js). */

import TransferEditor from '@/components/TransferEditor';

export default function NewTransferPage() {
  return <TransferEditor />;
}

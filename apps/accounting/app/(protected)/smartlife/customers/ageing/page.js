'use client';

/* Receivables ageing. Component: components/PartyAgeing.js; figures: acc_report_aging (migration v23). */

import PartyAgeing from '@/components/PartyAgeing';

export default function ReceivablesAgeingPage() {
  return <PartyAgeing side="customer" />;
}

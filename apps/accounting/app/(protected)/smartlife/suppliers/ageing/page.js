'use client';

/* Payables ageing. Component: components/PartyAgeing.js; figures: acc_report_aging (migration v23). */

import PartyAgeing from '@/components/PartyAgeing';

export default function PayablesAgeingPage() {
  return <PartyAgeing side="supplier" />;
}

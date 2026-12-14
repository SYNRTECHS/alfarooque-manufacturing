'use client';

/* Customers: the editable master shared with QuotePro (lib/partyMaster.js). The read-only SmartLife list is still at
   /smartlife/customers and is linked from this page as "History from SmartLife". */

import PartyMasterList from '@/components/PartyMasterList';

export default function CustomersPage() {
  return <PartyMasterList kind="customer" />;
}

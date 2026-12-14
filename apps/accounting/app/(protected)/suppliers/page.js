'use client';

/* Suppliers: the editable master shared with QuotePro (lib/partyMaster.js). The read-only SmartLife list is still at
   /smartlife/suppliers and is linked from this page as "History from SmartLife". */

import PartyMasterList from '@/components/PartyMasterList';

export default function SuppliersPage() {
  return <PartyMasterList kind="supplier" />;
}

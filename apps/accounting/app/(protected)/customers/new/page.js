'use client';

/* Add a customer: a full page, not a popup. */

import PartyMasterForm from '@/components/PartyMasterForm';

export default function NewCustomerPage() {
  return <PartyMasterForm kind="customer" />;
}

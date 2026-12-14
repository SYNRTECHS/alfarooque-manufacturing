'use client';

/* Edit one customer (read-only for a user without Edit on Customers): a full page, not a popup. */

import { useParams } from 'next/navigation';
import PartyMasterForm from '@/components/PartyMasterForm';

export default function EditCustomerPage() {
  const { id } = useParams();
  return <PartyMasterForm kind="customer" id={String(id || '')} />;
}

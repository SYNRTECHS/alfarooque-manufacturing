'use client';

/* Edit one supplier (read-only for a user without Edit on Suppliers): a full page, not a popup. */

import { useParams } from 'next/navigation';
import PartyMasterForm from '@/components/PartyMasterForm';

export default function EditSupplierPage() {
  const { id } = useParams();
  return <PartyMasterForm kind="supplier" id={String(id || '')} />;
}

'use client';

import { MasterEditPage } from '@/components/MasterData';

export default function EditBrandPage({ params }) {
  return <MasterEditPage kind="brands" id={params.id} />;
}

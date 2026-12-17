'use client';

import { MasterEditPage } from '@/components/MasterData';

export default function EditUnitPage({ params }) {
  return <MasterEditPage kind="units" id={params.id} />;
}

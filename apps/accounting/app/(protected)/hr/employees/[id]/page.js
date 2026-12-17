'use client';

/* One employee: profile, edit, documents and history. Component: components/hr/EmployeeForm.js. */

import { useParams } from 'next/navigation';
import EmployeeForm from '@/components/hr/EmployeeForm';

export default function HrEmployeePage() {
  const { id } = useParams();
  return <EmployeeForm key={id} id={id} />;
}

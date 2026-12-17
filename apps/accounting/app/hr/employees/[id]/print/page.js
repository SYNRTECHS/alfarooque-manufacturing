'use client';

/* Printable employee profile. Outside the (protected) route group on purpose, like the other print pages: no
   application shell is mounted, so the sheet prints alone. The session is still required (middleware matches /hr) and
   the employee API applies the same field rules as the profile (salary and ID details only for those who may see
   them). Sheet: components/hr/EmployeePrint.js. */

import { useParams } from 'next/navigation';
import EmployeePrint from '@/components/hr/EmployeePrint';

export default function HrEmployeePrintPage() {
  const { id } = useParams();
  return <EmployeePrint id={id} />;
}

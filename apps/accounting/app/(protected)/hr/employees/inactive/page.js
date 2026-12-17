'use client';

/* Inactive and terminated people. Component: components/hr/EmployeeList.js. */

import EmployeeList from '@/components/hr/EmployeeList';

export default function HrInactiveEmployeesPage() {
  return <EmployeeList preset="inactive" />;
}

'use client';

/* Employees (active by default). Component: components/hr/EmployeeList.js. */

import EmployeeList from '@/components/hr/EmployeeList';

export default function HrEmployeesPage() {
  return <EmployeeList preset="all" />;
}

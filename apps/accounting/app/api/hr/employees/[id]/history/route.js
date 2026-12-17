'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* An employee's history (View on Employees; salary changes need View on Salary & Bank Details). */
export const GET = createHrRoutes().employeeHistory.GET;

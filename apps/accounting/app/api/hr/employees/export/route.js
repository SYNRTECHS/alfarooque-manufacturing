'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* Employees as .xlsx with the list's filters (Export on Employees; salary and ID columns follow the caller's access). */
export const GET = createHrRoutes().employeesExport.GET;

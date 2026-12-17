'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* Deactivate, terminate or reactivate an employee (Delete on Employees). Handlers: lib/hrRoutes.js. */
export const POST = createHrRoutes().employeeStatus.POST;

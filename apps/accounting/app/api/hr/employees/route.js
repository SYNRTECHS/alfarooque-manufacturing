'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* Employees: GET list and search (View), POST create (Add). Handlers: lib/hrRoutes.js. */
const routes = createHrRoutes().employees;
export const GET = routes.GET;
export const POST = routes.POST;

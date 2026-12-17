'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* One employee: GET (View), PATCH (Edit). Employees are never deleted. Handlers: lib/hrRoutes.js. */
const routes = createHrRoutes().employee;
export const GET = routes.GET;
export const PATCH = routes.PATCH;

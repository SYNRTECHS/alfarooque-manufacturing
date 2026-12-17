'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* HR documents (company and employee): GET list (View), POST metadata (Add). Handlers: lib/hrRoutes.js. */
const routes = createHrRoutes().documents;
export const GET = routes.GET;
export const POST = routes.POST;

'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* Organization units for pickers and filters (View on any HR module). Handlers: lib/hrRoutes.js. */
export const GET = createHrRoutes().lookups.GET;

'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* HR dashboard figures (View on HR Dashboard). Handlers: lib/hrRoutes.js. */
export const GET = createHrRoutes().dashboard.GET;

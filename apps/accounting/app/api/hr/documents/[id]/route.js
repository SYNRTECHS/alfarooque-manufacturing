'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* One HR document: PATCH metadata (Edit), DELETE archive (Delete; nothing is erased). */
const routes = createHrRoutes().document;
export const PATCH = routes.PATCH;
export const DELETE = routes.DELETE;

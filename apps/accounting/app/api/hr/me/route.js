'use strict';

const { createHrRoutes } = require('@/lib/hrRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/* The signed-in user's own employee record, when an administrator linked their login. Handlers: lib/hrRoutes.js. */
export const GET = createHrRoutes().me.GET;

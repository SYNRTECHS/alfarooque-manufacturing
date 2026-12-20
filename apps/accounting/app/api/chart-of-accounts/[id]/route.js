'use strict';

/* One account: GET usage and the next child number (View); PATCH changes it or deactivates / restores it with a
   reason, DELETE removes an unused account with a reason (administrators). Audited in the database (v32). */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().account;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;
export const PATCH = routes.PATCH;
export const DELETE = routes.DELETE;

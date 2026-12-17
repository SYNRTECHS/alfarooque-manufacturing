'use strict';

/* Cost centres: GET the master with figures for a period (View on Cost Centers); POST creates, changes, archives or
   restores one, or imports SmartLife's list (administrators). Rules: lib/ledgerCoreRoutes.js, v32. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().costCenters;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;
export const POST = routes.POST;

'use strict';

/* Recurring journal templates: GET lists them with their runs (View), POST creates (Add) or changes (Edit, with id). */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().recurring;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;
export const POST = routes.POST;

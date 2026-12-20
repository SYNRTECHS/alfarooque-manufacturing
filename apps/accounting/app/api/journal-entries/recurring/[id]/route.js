'use strict';

/* One recurring template: POST { action: pause | resume } (Edit) or { action: generate, as_of } (Add): generates the
   due drafts on request. Nothing runs in the background and nothing is posted. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().recurringItem;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = routes.POST;

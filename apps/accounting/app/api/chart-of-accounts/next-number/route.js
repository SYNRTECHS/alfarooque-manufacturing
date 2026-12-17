'use strict';

/* The next free account number below a parent (?parent=<id>; none = a new top-level account). View. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().nextNumber;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;

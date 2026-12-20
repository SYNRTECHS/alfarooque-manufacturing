'use strict';

/* Read-only integrity check of the chart (acc_chart_integrity): duplicates, orphans, cycles, depth, parents against
   SmartLife's own. View. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().integrity;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;

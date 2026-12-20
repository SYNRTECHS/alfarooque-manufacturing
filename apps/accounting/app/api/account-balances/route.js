'use strict';

/* Account balances: the chart's figures as of a date (acc_ledger_chart), read-only, under the Account Balances module
   (?as_of=&branch=). View. Rules and handlers: lib/ledgerCoreRoutes.js. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().balances;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;

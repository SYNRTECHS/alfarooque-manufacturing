'use strict';

/* Chart of accounts (supabase/acc-schema-v32-ledger-core.sql). GET the tree data with balances (View on Chart of
   Accounts); POST creates an account (administrators). The legacy handler that wrote straight to the table is gone;
   rules and handlers: lib/ledgerCoreRoutes.js. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().chart;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;
export const POST = routes.POST;

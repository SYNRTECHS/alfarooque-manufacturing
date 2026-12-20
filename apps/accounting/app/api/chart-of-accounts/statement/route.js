'use strict';

/* Account statement over the imported SmartLife ledger and the native books (acc_ledger_account_statement).
   ?account=<number>&from=&to=&branch=&children=true|false. View on Chart of Accounts. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().statement;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;

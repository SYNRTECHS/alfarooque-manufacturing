'use strict';

/* The journal book: every posted entry of a period, before and after the cutover (acc_ledger_entry_list), paged.
   ?from=&to=&q=&src=native|imported&page=&pageSize=. View on Journal Entries. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().ledgerList;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;

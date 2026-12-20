'use strict';

/* One ledger entry in full, native or SmartLife-era (acc_ledger_entry). POST { action: copy | approve | correct }:
   copy opens a new draft (Add), approve records the approval of a draft journal (Post), correct reverses a posted
   journal and opens a corrected draft (Reverse and Add). SmartLife-era entries are read-only: copy only. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().entry;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;
export const POST = routes.POST;

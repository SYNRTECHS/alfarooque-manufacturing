'use strict';

/* Reverses one settlement of one imported SmartLife sales invoice: POST { reason } (Record payment on Sales Invoices).
   Rules and handlers: lib/sourceSettlementsRoutes.js, lib/sourceSettlements.js. */

const handlers = require('@/lib/sourceSettlementsRoutes').reversal('invoice');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

'use strict';

/* Reverses one settlement of one imported SmartLife purchase invoice: POST { reason } (Record payment on Purchase Invoices).
   Rules and handlers: lib/sourceSettlementsRoutes.js, lib/sourceSettlements.js. */

const handlers = require('@/lib/sourceSettlementsRoutes').reversal('bill');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

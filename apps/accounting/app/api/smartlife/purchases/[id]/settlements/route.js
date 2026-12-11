'use strict';

/* Settlements of one imported SmartLife purchase invoice recorded here after the cutover: GET reads what is open and what was
   recorded (View on Purchase Invoices), POST records one with an Idempotency-Key header (Record payment).
   Rules and handlers: lib/sourceSettlementsRoutes.js, lib/sourceSettlements.js. */

const handlers = require('@/lib/sourceSettlementsRoutes').collection('bill');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

'use strict';

/* One transfer: GET reads it with the blockers of a draft (View), PATCH updates a draft (Edit), DELETE deletes a draft (Delete).
   Permission module: Account Balances (/api/banking is aliased to it) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('transfer').item;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const PATCH = handlers.PATCH;
export const DELETE = handlers.DELETE;

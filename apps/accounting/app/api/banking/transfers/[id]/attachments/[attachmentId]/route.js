'use strict';

/* One attachment of one transfer: GET streams the file (View), DELETE soft-deletes it (Delete).
   Permission module: Account Balances (/api/banking is aliased to it) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('transfer').attachment;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const DELETE = handlers.DELETE;

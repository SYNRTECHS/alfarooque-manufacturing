'use strict';

/* One attachment of one payment voucher: GET streams the file (View), DELETE soft-deletes it (Delete).
   Permission module: Payments (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('payment').attachment;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const DELETE = handlers.DELETE;

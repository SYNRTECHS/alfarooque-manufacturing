'use strict';

/* The printable receipt voucher as JSON (View). A draft has none yet.
   Permission module: Receipts (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('receipt').voucher;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

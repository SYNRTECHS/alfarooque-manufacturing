'use strict';

/* Open documents of one party that a receipt voucher may be allocated to (View).
   Permission module: Receipts (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('receipt').openDocuments;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

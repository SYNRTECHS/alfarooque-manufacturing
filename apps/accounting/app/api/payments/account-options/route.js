'use strict';

/* Cash and bank accounts and line accounts a payment voucher may use (View).
   Permission module: Payments (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('payment').accountOptions;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

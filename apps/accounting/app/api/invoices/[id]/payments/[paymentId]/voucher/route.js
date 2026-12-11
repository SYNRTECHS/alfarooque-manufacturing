'use strict';

/* Voucher of one receipt or refund of a native sales invoice: GET answers the voucher as JSON (View on Sales Invoices).
   Rules and handlers: lib/paymentVoucherRoutes.js, lib/paymentVoucher.js. */

const handlers = require('@/lib/paymentVoucherRoutes').voucher('invoice');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

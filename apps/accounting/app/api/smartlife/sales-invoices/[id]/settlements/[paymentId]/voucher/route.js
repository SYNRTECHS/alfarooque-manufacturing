'use strict';

/* Voucher of one settlement of an imported SmartLife sales invoice: GET answers the voucher as JSON (View on Sales Invoices).
   Rules and handlers: lib/paymentVoucherRoutes.js, lib/paymentVoucher.js. */

const handlers = require('@/lib/paymentVoucherRoutes').voucher('source-invoice');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

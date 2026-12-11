'use strict';

/* Voucher of one settlement of an imported SmartLife purchase invoice: GET answers the voucher as JSON (View on Purchase Invoices).
   Rules and handlers: lib/paymentVoucherRoutes.js, lib/paymentVoucher.js. */

const handlers = require('@/lib/paymentVoucherRoutes').voucher('source-bill');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

'use strict';

/* Voucher of one payment or refund of a native purchase bill: GET answers the voucher as JSON (View on Purchase Invoices).
   Rules and handlers: lib/paymentVoucherRoutes.js, lib/paymentVoucher.js. */

const handlers = require('@/lib/paymentVoucherRoutes').voucher('bill');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

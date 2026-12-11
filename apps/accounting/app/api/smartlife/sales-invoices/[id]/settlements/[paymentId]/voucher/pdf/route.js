'use strict';

/* Voucher of one settlement of an imported SmartLife sales invoice, as a PDF: the voucher page printed by the server (View on Sales Invoices).
   Rules and handlers: lib/paymentVoucherRoutes.js, lib/paymentVoucher.js. */

const handlers = require('@/lib/paymentVoucherRoutes').voucherPdf('source-invoice');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const GET = handlers.GET;

'use strict';

/* Voucher of one settlement of an imported SmartLife purchase invoice, as a PDF: the voucher page printed by the server (View on Purchase Invoices).
   Rules and handlers: lib/paymentVoucherRoutes.js, lib/paymentVoucher.js. */

const handlers = require('@/lib/paymentVoucherRoutes').voucherPdf('source-bill');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const GET = handlers.GET;

'use strict';

/* The printable receipt voucher as a PDF: the voucher page printed by the server (View).
   Permission module: Receipts (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('receipt').voucherPdf;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export const GET = handlers.GET;

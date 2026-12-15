'use strict';

/* Attachments of one receipt voucher: GET lists them (View), POST uploads one file as multipart/form-data (Edit).
   Permission module: Receipts (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('receipt').attachments;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

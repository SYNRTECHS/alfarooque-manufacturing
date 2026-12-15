'use strict';

/* Attachments of one payment voucher: GET lists them (View), POST uploads one file as multipart/form-data (Edit).
   Permission module: Payments (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('payment').attachments;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

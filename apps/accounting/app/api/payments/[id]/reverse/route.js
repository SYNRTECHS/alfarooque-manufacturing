'use strict';

/* Reverses a posted payment voucher with a reason (Reverse): swapped journal entry, payment row reversed.
   Permission module: Payments (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('payment').reverse;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

'use strict';

/* Reverses a posted expense with a reason (Reverse): a journal entry with the sides swapped.
   Permission module: Expenses (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('expense').reverse;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

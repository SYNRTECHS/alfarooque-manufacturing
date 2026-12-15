'use strict';

/* Reverses a posted journal entry with a reason (Reverse): a journal entry with the sides swapped.
   Permission module: Journal Entries (/journal-entries is aliased to journals) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('journal').reverse;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

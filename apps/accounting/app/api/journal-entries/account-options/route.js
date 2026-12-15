'use strict';

/* Accounts a journal entry may use (View).
   Permission module: Journal Entries (/journal-entries is aliased to journals) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('journal').accountOptions;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

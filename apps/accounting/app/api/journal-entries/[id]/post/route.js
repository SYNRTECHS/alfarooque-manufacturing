'use strict';

/* Posts a draft journal entry to the ledger (Post). Refused while voucher posting is switched off.
   Permission module: Journal Entries (/journal-entries is aliased to journals) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('journal').post;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

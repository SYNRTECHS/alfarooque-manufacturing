'use strict';

/* Posts a draft transfer to the ledger (Post). Refused while voucher posting is switched off.
   Permission module: Account Balances (/api/banking is aliased to it) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('transfer').post;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

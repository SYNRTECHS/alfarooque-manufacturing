'use strict';

/* Posts a draft payment voucher to the ledger (Post). Refused while voucher posting is switched off.
   Permission module: Payments (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('payment').post;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handlers.POST;

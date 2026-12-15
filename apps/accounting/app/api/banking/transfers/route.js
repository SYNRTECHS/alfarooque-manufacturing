'use strict';

/* List and new drafts of transfers: GET lists (View; ?format=xlsx = Excel, Export), POST creates a draft (Add).
   Permission module: Account Balances (/api/banking is aliased to it) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('transfer').collection;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

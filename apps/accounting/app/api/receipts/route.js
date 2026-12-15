'use strict';

/* List and new drafts of receipt vouchers: GET lists (View; ?format=xlsx = Excel, Export), POST creates a draft (Add).
   Permission module: Receipts (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('receipt').collection;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

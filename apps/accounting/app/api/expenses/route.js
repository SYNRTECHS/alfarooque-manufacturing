'use strict';

/* List and new drafts of expenses: GET lists (View; ?format=xlsx = Excel, Export), POST creates a draft (Add).
   Permission module: Expenses (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('expense').collection;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

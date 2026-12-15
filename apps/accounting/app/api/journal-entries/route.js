'use strict';

/* List and new drafts of journal entries: GET lists (View; ?format=xlsx = Excel, Export), POST creates a draft (Add).
   Permission module: Journal Entries (/journal-entries is aliased to journals) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('journal').collection;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

'use strict';

/* Cash and bank (Account Balances module): GET the ledger balance of every cash and bank account as of a day (View).
   The old handler listed and created rows of a legacy bank-account table directly; it was replaced in the same change
   that opened /api/banking in middleware.js. Cash and bank accounts are created and changed at
   /api/banking/money-accounts (Manage); POST here answers 405 in JSON. Handlers: lib/vouchersRoutes.js. */

const handlers = require('@/lib/vouchersRoutes').createBankingRoutes();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;

'use strict';

/* Retired. This route listed and wrote rows of a legacy bank-transaction table directly, outside the books. Money now
   moves through vouchers (receipts, payments, expenses, transfers) posted by the database functions of v25. Every
   method answers 410 here, in the handler itself, because middleware.js lets /api/banking through since cash and bank
   balances and transfers live under it (see lib/retiredApi.js). */

const { retired } = require('@/lib/retiredApi');

export const dynamic = 'force-dynamic';

export const GET = retired;
export const POST = retired;

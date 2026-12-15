'use strict';

/* The printable transfer as JSON (View). A draft has none yet.
   Permission module: Account Balances (/api/banking is aliased to it) (from the URL). Rules and handlers: lib/vouchersRoutes.js, lib/vouchers.js. */

const handlers = require('@/lib/vouchersRoutes').createVoucherRoutes('transfer').voucher;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;

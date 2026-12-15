'use strict';

/* Cash and bank accounts used by vouchers: GET balances and the chart accounts one may be created on (View), POST creates
   one and PATCH changes or switches one off/on (Manage). Permission module: Account Balances (/api/banking is aliased to
   it). The only path under /api/banking that middleware.js lets through; the rest stays retired until its handlers
   are replaced. Rules and handlers: lib/vouchersRoutes.js. */

const handlers = require('@/lib/vouchersRoutes').createMoneyAccountRoutes();

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = handlers.GET;
export const POST = handlers.POST;
export const PATCH = handlers.PATCH;

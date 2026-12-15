'use strict';

/* The answer of a retired local financial API, given by the route handler itself.

   middleware.js already answers 410 for these paths, but a route must not depend on the middleware for that: a request
   that reaches the handler without passing through the middleware (Next.js 14.2.15 skips it for a request carrying an
   internal x-middleware-subrequest header, CVE-2025-29927, on a self-hosted or development server; verified on the
   isolated stack) would otherwise run the old handler, which wrote straight to the table. For /api/payments that
   meant changing or deleting a posted payment or settlement without a reversal entry.

   A posted payment changes in exactly one way: acc_reverse_payment, through the document's own route
   (/api/invoices/<id>, /api/bills/<id>, /api/smartlife/<type>/<id>/settlements/<payment>/reverse), or, for the payment
   row of a receipt or payment voucher (v25), acc_reverse_voucher through /api/receipts/<id>/reverse or
   /api/payments/<id>/reverse. /api/payments itself now serves payment vouchers (lib/vouchersRoutes.js). */

const RETIRED_MESSAGE = 'This local financial API is retired. SmartLife is the financial source of truth.';

function retired() {
  return new Response(JSON.stringify({ error: RETIRED_MESSAGE }), { status: 410, headers: { 'Content-Type': 'application/json' } });
}

module.exports = { RETIRED_MESSAGE, retired };

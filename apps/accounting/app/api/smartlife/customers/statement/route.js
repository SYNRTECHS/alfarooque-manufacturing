'use strict';

/* Customer account statement by documents and their payments.
   GET ?party=&from=&to=              JSON  (View on Customers)
   GET ?party=&from=&to=&format=xlsx  Excel (Export on Customers)
   Handlers: lib/partyStatementRoutes.js. Figures: acc_party_statement (migration v16). */

const { statementHandler } = require('@/lib/partyStatementRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = statementHandler('customer');

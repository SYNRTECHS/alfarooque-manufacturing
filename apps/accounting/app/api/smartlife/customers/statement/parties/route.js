'use strict';

/* Customers that have documents in the totals, with document count and balance, for the statement party picker.
   GET ?q=&page=   (View on Customers). Handlers: lib/partyStatementRoutes.js. */

const { partiesHandler } = require('@/lib/partyStatementRoutes');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = partiesHandler('customer');

'use strict';

/* Cost-centre statement (acc_cost_center_statement): ?code=&from=&to=&branch=&children=. View on Cost Centers. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().costCenterStatement;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;

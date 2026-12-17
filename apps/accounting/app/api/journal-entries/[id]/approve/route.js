'use strict';

/* Approval of a draft manual journal (v32 acc_journal_approvals): GET reads it (View), POST approves the version shown
   (Post on Journal Entries). Approval records who checked the draft; it never posts. */

const routes = require('@/lib/ledgerCoreRoutes').createLedgerRoutes().approval;

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = routes.GET;
export const POST = routes.POST;

'use strict';

/* Settings → Accounting setup → Statements (native books). Administrators only.
   GET ?from=YYYY-MM-DD&to=YYYY-MM-DD  income statement for the period and financial position at the last date, from
       the entries posted in this app (lib/nativeStatements.js over the native trial balance). Defaults as the trial
       balance: from the cutover date to today. */

const { adminRoute } = require('@/lib/accountingSetupHttp');
const { financialStatements } = require('@/lib/nativeStatements');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(async ({ req, sb }) => {
  const query = new URL(req.url).searchParams;
  const tb = await store.trialBalance(sb, query.get('from') || undefined, query.get('to') || undefined);
  return financialStatements(tb);
});

'use strict';

/* Settings → Accounting setup → Chart of accounts. Administrators only.
   GET   every account, in tree order, with where it came from and which posting keys use it.
   POST  { action: 'import' }  copy the chart of the old ERP (idempotent; local edits are kept; nothing is deleted). */

const { json } = require('@/lib/http');
const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.chart(sb));

export const POST = adminRoute(async ({ sb, actor, body }) => {
  if (body.action !== 'import') return json({ error: 'Unknown action.' }, 400);
  return { result: await store.importChart(sb, actor) };
}, { withBody: true });

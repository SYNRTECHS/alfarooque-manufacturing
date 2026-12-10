'use strict';

/* Settings → Accounting setup → Periods. Administrators only.
   GET   the fiscal periods.
   POST  { action: 'create_year', year }          twelve monthly periods of that fiscal year (existing ones are kept)
         { action: 'close',  id, reason }          no journal can then be posted with a date inside the period
         { action: 'reopen', id, reason }
   Closing and reopening need a reason and are audited. */

const { json } = require('@/lib/http');
const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.periods(sb));

export const POST = adminRoute(async ({ sb, actor, body }) => {
  if (body.action === 'create_year') {
    const result = await store.createYear(sb, body, actor);
    return { result, ...(await store.periods(sb)) };
  }
  if (body.action === 'close' || body.action === 'reopen') {
    const result = await store.setPeriodClosed(sb, body, actor, body.action === 'close');
    return { result, ...(await store.periods(sb)) };
  }
  return json({ error: 'Unknown action.' }, 400);
}, { withBody: true });

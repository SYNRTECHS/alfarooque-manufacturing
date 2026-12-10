'use strict';

/* Settings → Accounting setup → Cutover date. Administrators only.
   GET   the cutover date and what depends on it.
   POST  { cutover_date: 'YYYY-MM-DD', reason? }  set or change it. A change needs a reason. Refused while an opening
         balance stands, when native entries are dated before the new date, or when the date is in a closed period. */

const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.cutover(sb));

export const POST = adminRoute(async ({ sb, actor, body }) => {
  const result = await store.setCutover(sb, body, actor);
  return { result, ...(await store.cutover(sb)) };
}, { withBody: true });

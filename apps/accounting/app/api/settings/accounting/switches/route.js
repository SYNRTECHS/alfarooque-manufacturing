'use strict';

/* Settings → Accounting setup → Native posting switches. Administrators only.
   GET   the three switches (sales invoice issuing, purchase invoice posting, voucher and journal posting), whether each
         is on, what each still needs, and the last change.
   POST  { switch, enabled: true|false, reason }  turn one on or off. Turning on is refused by the database
         (acc_set_posting_switch, supabase/acc-schema-v28-posting-switches.sql) until its prerequisites are met;
         every change is audited with its reason. */

const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.switches(sb));

export const POST = adminRoute(async ({ sb, actor, body }) => {
  const result = await store.setSwitch(sb, body, actor);
  /* The change is committed: a failed refresh must not turn it into an error (the screen reloads on its own). */
  let refreshed = {};
  try { refreshed = await store.switches(sb); } catch (_) { refreshed = { refresh_failed: true }; }
  return { result, ...refreshed };
}, { withBody: true });

'use strict';

/* Settings → Accounting setup → Posting-account evidence. Administrators only.
   GET   per posting key: the accounts SmartLife's own documents used on that side (grouped by heading, with ledger
         balance and line counts) and, only when the evidence leaves exactly one, a recommended account. Read-only.
         ?heading=<account id>  every postable account below that heading, with balance and line counts.
   POST  { action: 'create_account', account_code, name, name_ar?, parent_id?, account_type? }
           a new account, created only because the administrator asked for it. It is not mapped to anything: mapping
           stays a separate step on the posting-accounts route. */

const { json } = require('@/lib/http');
const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ req, sb }) => {
  const heading = new URL(req.url).searchParams.get('heading');
  return heading ? store.headingAccounts(sb, heading) : store.postingRecommendations(sb);
});

export const POST = adminRoute(async ({ sb, actor, body }) => {
  if (body.action !== 'create_account') return json({ error: 'Unknown action.' }, 400);
  return json(await store.createAccount(sb, body, actor), 201);
}, { withBody: true });

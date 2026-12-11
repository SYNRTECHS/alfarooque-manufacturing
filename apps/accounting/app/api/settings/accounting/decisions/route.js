'use strict';

/* Settings → Accounting setup → Decisions. Administrators only.
   GET   the business decisions that are still open, each with the figures it needs, computed from the data:
         account types, posting accounts, the cutover date and its options, the rounding residual of the opening
         balance, and the old ERP's draft entries. ?cutover=YYYY-MM-DD computes the cutover and rounding figures for
         that date instead of the configured one (a what-if: it changes nothing and closes no decision).
   POST  { action: 'set_rounding_account', account_id | null }
           records (or clears) the account the accountant chose for the opening balance's rounding residual.
   Nothing on this route sets the cutover date, posts a journal or maps an account. */

const { json } = require('@/lib/http');
const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ req, sb }) => store.decisions(sb, new URL(req.url).searchParams.get('cutover')));

export const POST = adminRoute(async ({ sb, actor, body }) => {
  if (body.action !== 'set_rounding_account') return json({ error: 'Unknown action.' }, 400);
  const result = await store.setRoundingAccount(sb, body, actor);
  return { result, ...(await store.decisions(sb)) };
}, { withBody: true });

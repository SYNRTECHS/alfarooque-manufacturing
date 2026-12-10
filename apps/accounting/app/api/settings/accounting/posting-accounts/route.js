'use strict';

/* Settings → Accounting setup → Posting accounts. Administrators only.
   GET   the nine posting keys, the account each is mapped to and whether that account still fits.
   POST  { key, account_id }  map one key. The database checks the key, the account, its type and that entries already
         posted through the key are not split (acc_set_posting_account), and audits the change. */

const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.postingAccounts(sb));

export const POST = adminRoute(async ({ sb, actor, body }) => {
  const result = await store.setPostingAccount(sb, body, actor);
  return { result, ...(await store.postingAccounts(sb)) };
}, { withBody: true });

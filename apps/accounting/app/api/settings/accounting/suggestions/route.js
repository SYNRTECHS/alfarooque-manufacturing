'use strict';

/* Settings → Accounting setup → Account-type suggestions. Administrators only.
   GET   for every account without a type: the suggested type, its basis in words and its confidence ('certain' or
         'review'), or that there is no evidence; plus the progress counts. Read-only: reading never sets a type.
   POST  { action: 'accept', items: [{ account_id, account_type }] }
           the accountant's decision for those accounts. The chosen type may be the suggested one or another; the
           database records which (accepted / overruled) with the suggestion's basis, per account.
         { action: 'accept_certain', heading_id }
           accepts every 'certain' suggestion on that heading and below it. 'review' suggestions are left alone.
         { action: 'load_source_metadata', rows: [...] }
           records what SmartLife's own chart states per account (section, parent, normal side). Evidence only. */

const { json } = require('@/lib/http');
const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.typeSuggestions(sb));

export const POST = adminRoute(async ({ sb, actor, body }) => {
  let result;
  if (body.action === 'accept') result = await store.applyTypes(sb, body, actor);
  else if (body.action === 'accept_certain') result = await store.acceptCertain(sb, body, actor);
  else if (body.action === 'load_source_metadata') result = await store.loadSourceMeta(sb, body, actor);
  else return json({ error: 'Unknown action.' }, 400);
  return { result, ...(await store.typeSuggestions(sb)) };
}, { withBody: true });

'use strict';

/* One account of the chart. Administrators only.
   PATCH { name?, name_ar?, account_type?, is_postable?, is_active?, apply_type_to_untyped_descendants? }
   The change is validated and audited in the database (acc_update_account). */

const { json } = require('@/lib/http');
const { isUuid } = require('@/lib/accountingSetup');
const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const PATCH = adminRoute(({ sb, actor, body, params }) => {
  if (!isUuid(params.id)) return json({ error: 'That account no longer exists.', code: 'ACCOUNT_NOT_FOUND' }, 404);
  return store.updateAccount(sb, params.id, body, actor);
}, { withBody: true });

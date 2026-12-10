'use strict';

/* Settings → Accounting setup → Tax codes. Administrators only.
   GET    every code with the number of document lines that use it.
   POST   { code, name, name_ar?, rate_pct, tax_type? }                    add
   PATCH  { id, code?, name?, name_ar?, rate_pct?, tax_type?, is_active? }  edit or deactivate
   There is no delete. The rate and type of a code that is used on a document cannot change. */

const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.taxCodes(sb));
export const POST = adminRoute(({ sb, actor, body }) => store.saveTaxCode(sb, body, actor, false), { withBody: true });
export const PATCH = adminRoute(({ sb, actor, body }) => store.saveTaxCode(sb, body, actor, true), { withBody: true });

'use strict';

/* Settings → Accounting setup → Overview. Administrators only.
   GET  what is configured (chart, posting accounts, tax codes, periods, cutover, opening balance, the two posting
        switches) and what still blocks native posting. Read-only: the switches are shown, never changed here. */

const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(({ sb }) => store.status(sb));

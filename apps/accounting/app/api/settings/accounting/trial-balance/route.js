'use strict';

/* Settings → Accounting setup → Trial balance (native books). Administrators only.
   GET  ?from=YYYY-MM-DD&to=YYYY-MM-DD  opening, movement and closing per account from the entries posted in this app,
        with heading totals and whether it balances. Defaults: from the cutover date to today.
        &format=xlsx[&lang=ar]  the same rows as a workbook (lib/sheets.js, the Excel writer behind /api/export/xlsx). */

const { adminRoute } = require('@/lib/accountingSetupHttp');
const { trialBalanceSheet } = require('@/lib/accountingSetup');
const { buildXlsx, xlsxResponse } = require('@/lib/sheets');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(async ({ req, sb }) => {
  const query = new URL(req.url).searchParams;
  const tb = await store.trialBalance(sb, query.get('from') || undefined, query.get('to') || undefined);
  if (query.get('format') !== 'xlsx') return tb;
  const sheet = trialBalanceSheet(tb, query.get('lang') === 'ar' ? 'ar' : 'en');
  return xlsxResponse(await buildXlsx(sheet), `trial-balance_${tb.date_from}_${tb.date_to}.xlsx`);
});

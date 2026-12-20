'use strict';

/* Financial reports over the ledger-report engine (supabase/acc-schema-v33-financial-reports.sql). Permission: the
   Financial Reports module — View to read, Export for a workbook. Read-only: the year-end closing is a preview in this
   release (approval comes later), so there is no write here.

   GET ?report=trial-balance        &fiscal_year= | &from=&to=  &branch= &cost_center= &account_type= &search= &party= &include_zero=
       ?report=income-statement     &fiscal_year= | &from=&to=  &branch= &cost_center= &compare=previous_year
       ?report=financial-position   &as_of= | &fiscal_year=     &branch= &compare=previous_year
       ?report=products-balances    &fiscal_year= | &from=&to=  &branch= &category= &brand= &unit= &category_type= &search= &non_zero=
       ?report=stock-card           &product=<uuid> &from=&to= &branch=
       ?report=dimensions | opening-check&fiscal_year= | closing-preview&fiscal_year=&equity_account=
       &format=xlsx[&lang=ar][&level=N]   the same table as a workbook (lib/ledgerReports.js tables)

   Every answer is JSON (or the workbook); a refusal carries a code and a fixed text, never a database message. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/ledgerReportsStore');
const shape = require('@/lib/ledgerReports');
const { buildTableWorkbook } = require('@/lib/reportExcel');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LOADERS = {
  'trial-balance': store.trialBalance,
  'income-statement': store.incomeStatement,
  'financial-position': store.financialPosition,
  'products-balances': store.productBalances,
  'stock-card': store.stockCard,
  dimensions: sb => store.dimensions(sb),
  'opening-check': store.openingCheck,
  'closing-preview': store.closingPreview,
};
const TABLES = {
  'trial-balance': (d, lang, q) => shape.trialBalanceTable(d, lang, { maxLevel: Number(q.level) || null, showParents: q.show_parents !== 'false' }),
  'income-statement': (d, lang) => shape.incomeStatementTable(d, lang),
  'financial-position': (d, lang, q) => shape.financialPositionTable(d, lang, { maxLevel: Number(q.level) || null }),
  'products-balances': (d, lang) => shape.productBalancesTable(d, lang),
  'stock-card': (d, lang) => shape.stockCardTable(d, lang),
};

function failure(error) {
  if (error instanceof store.ReportError) return json({ error: error.message, code: error.code }, error.status);
  if (error && error.code === 'NO_CONFIG') return json({ error: 'The database connection is not configured.', code: 'NO_CONFIG' }, 503);
  console.error('[accounting/financial-reports] unexpected:', error && error.message);
  return json({ error: 'The report could not be loaded.' }, 500);
}

export async function GET(req) {
  const url = new URL(req.url);
  const q = Object.fromEntries([...url.searchParams.entries()].map(([k, v]) => [k, String(v).trim()]));
  const xlsx = q.format === 'xlsx';
  const { response } = await requireAction(req, xlsx ? 'export' : 'view');
  if (response) return response;
  const loader = LOADERS[q.report];
  if (!loader) return json({ error: 'Unknown report.', code: 'UNKNOWN_REPORT' }, 400);
  try {
    const data = await loader(getDb(), q);
    if (!xlsx) return json({ report: q.report, data });
    if (!TABLES[q.report]) return json({ error: 'This report has no workbook.', code: 'NO_WORKBOOK' }, 400);
    const lang = q.lang === 'ar' ? 'ar' : 'en';
    const company = await store.companyName(getDb(), lang);   // from the accounting settings, never a fixed text
    const buffer = await buildTableWorkbook({ table: TABLES[q.report](data, lang, q), companyName: company || undefined, lang });
    const stamp = [data.date_from, data.date_to, data.as_of].filter(Boolean).join('_') || 'report';
    return new Response(buffer, { status: 200, headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${q.report}-${stamp}.xlsx"`, 'Cache-Control': 'no-store' } });
  } catch (error) { return failure(error); }
}

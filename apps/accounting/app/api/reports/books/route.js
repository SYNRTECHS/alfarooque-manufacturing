'use strict';

const { INVOICE_COMPANY } = require('@/lib/invoiceCompany');

/* Financial reports of the books kept here, alone ("native") and together with the imported SmartLife ledger
   ("combined"). Read-only. Permission: the Financial Reports module (View; Export for the Excel file).

   GET ?report=trial-balance | ledger | statements | cash-flow     &basis=native|combined &from=YYYY-MM-DD &to=YYYY-MM-DD
                                                                  (ledger: &account=<number>; cash-flow: &cash_root=<heading>)
       ?report=aging-receivables | aging-payables                  &as_of=YYYY-MM-DD &age_by=due|document
       ?report=vat-check | cost-centers                            &from= &to=
       ?report=inventory                                           &as_of=
       ?report=accounts                                            the chart for the account picker
       ?report=entry &src=native|imported &key=<entry>             one entry with its lines and its document (drill-down)
       ?report=cash-lines &account= …                              the entries behind one cash-flow line
       ?report=cost-center-lines &number= …                        the lines of one cost centre
       &format=xlsx[&lang=ar]                                      the same table as a workbook (lib/bookReportTables.js)

   Every answer is JSON (or the workbook); a refusal carries a code and a fixed text, never a database message. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/bookReportsStore');
const { reportTable } = require('@/lib/bookReportTables');
const { buildTableWorkbook } = require('@/lib/reportExcel');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const LOADERS = {
  'trial-balance': store.trialBalance,
  ledger: store.accountLedger,
  statements: store.statements,
  'cash-flow': store.cashFlow,
  'aging-receivables': (sb, q) => store.aging(sb, 'sale', q),
  'aging-payables': (sb, q) => store.aging(sb, 'purchase', q),
  'vat-check': store.vatCheck,
  'cost-centers': store.costCenters,
  inventory: store.inventory,
  'vat-return': store.vatReturn,
  'reconcile-payables': (sb, q) => store.partyReconciliation(sb, 'payables', q),
  'reconcile-receivables': (sb, q) => store.partyReconciliation(sb, 'receivables', q),
  'allocation-payables': (sb, q) => store.allocationProposals(sb, 'payables', q),
  'allocation-receivables': (sb, q) => store.allocationProposals(sb, 'receivables', q),
  'partners-current': store.trialBalance,
  depreciation: store.trialBalance,
  'profit-distribution': async (sb, q) => ({ ...(await store.trialBalance(sb, q)), income_result: (await store.statements(sb, q)).income.result }),
};
const DETAILS = {
  accounts: sb => store.accounts(sb),
  entry: store.entry,
  'cash-lines': store.cashFlowLines,
  'cost-center-lines': store.costCenterLines,
};

export async function GET(req) {
  const url = new URL(req.url);
  const get = key => (url.searchParams.get(key) || '').trim();
  const xlsx = get('format') === 'xlsx';
  const { response } = await requireAction(req, xlsx ? 'export' : 'view');
  if (response) return response;

  const report = get('report');
  const query = { basis: get('basis') || undefined, from: get('from') || undefined, to: get('to') || undefined, as_of: get('as_of') || undefined,
    age_by: get('age_by') || undefined, account: get('account') || undefined, cash_root: get('cash_root') || undefined,
    number: url.searchParams.get('number') || '', src: get('src') || undefined, key: get('key') || undefined };
  try {
    const sb = getDb();
    if (DETAILS[report]) return json(await DETAILS[report](sb, query));
    if (!LOADERS[report]) return json({ error: 'Unknown report.', code: 'UNKNOWN_REPORT' }, 400);
    const data = await LOADERS[report](sb, query);
    if (!xlsx) return json({ report, data });
    const lang = get('lang') === 'ar' ? 'ar' : 'en';
    const buffer = await buildTableWorkbook({ table: reportTable(report, data, lang), companyName: lang === 'ar' ? INVOICE_COMPANY.name_ar : INVOICE_COMPANY.name_en, lang });
    const stamp = [data.date_from, data.date_to, data.as_of].filter(Boolean).join('_') || 'report';
    return new Response(buffer, {
      status: 200,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${report}${data.basis ? '-' + data.basis : ''}-${stamp}.xlsx"`,
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    if (error instanceof store.ReportError) return json({ error: error.message, code: error.code }, error.status);
    if (error && error.code === 'NO_CONFIG') return json({ error: 'The database connection is not configured.', code: 'NO_CONFIG' }, 503);
    console.error('[accounting/reports/books] unexpected:', error && error.message);
    return json({ error: 'The report could not be loaded.' }, 500);
  }
}

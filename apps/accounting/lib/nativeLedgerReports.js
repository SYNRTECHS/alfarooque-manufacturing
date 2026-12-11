'use strict';

/* The native basis of the three ledger listings (Daily Move, Receipts, Cash Receipts): the same pages, row shape,
   Excel and PDF as the SmartLife listings, fed from the books kept here when the request carries ?basis=native.
   Server-only.

   Which native vouchers answer which SmartLife listing is taken from the imported ledger itself, not from the page
   titles: SmartLife's 'receipt' entries credit the cash accounts (money paid out) and its 'catch_receipt' entries debit
   them (money received). So:
     receipts       <- native vouchers with payment_type 'payment'  (money paid out)
     cash-receipts  <- native vouchers with payment_type 'receipt'  (money received)                              */

const { json } = require('./http');
const store = require('./bookReportsStore');
const { LEDGER_REPORTS } = require('./ledgerReportDefs');

const NATIVE_SOURCE_LABEL = 'Books kept in this app (native ledger: acc_journal_entries / acc_payments)';
const isNativeBasis = req => (new URL(req.url).searchParams.get('basis') || '').trim().toLowerCase() === 'native';

/* "All dates" on a listing means the whole native ledger, not the default period of a statement. */
const wholeLedger = query => ({ from: query.from || '1900-01-01', to: query.to || '2200-12-31' });

async function loadNativeLedgerReport(sb, reportKey, query) {
  const range = wholeLedger(query);
  const options = { sort: query.sort, direction: query.direction };
  if (reportKey === 'daily-move') return store.journal(sb, range, options);
  if (reportKey === 'receipts') return store.payments(sb, range, 'out', options);
  if (reportKey === 'cash-receipts') return store.payments(sb, range, 'in', options);
  throw new store.ReportError(400, 'UNKNOWN_REPORT', 'Unknown report.');
}

/* The route's whole answer for ?basis=native, or null when the request is for the SmartLife listing. */
async function nativeLedgerReport(req, sb, reportKey, query) {
  if (!isNativeBasis(req)) return null;
  try {
    const result = await loadNativeLedgerReport(sb, reportKey, query);
    return json({ ...result, branches: [], filters: { ...query, basis: 'native' } });
  } catch (error) {
    if (error instanceof store.ReportError) return json({ error: error.message, code: error.code }, error.status);
    console.error('[accounting/native ledger report] unexpected:', error && error.message);
    return json({ error: 'Could not load the report.' }, 500);
  }
}

/* The report definition with its native title, columns and totals (lib/ledgerReportDefs.js). */
function nativeReportDef(reportKey) {
  const report = LEDGER_REPORTS[reportKey];
  return report && report.native ? { ...report, ...report.native } : report;
}

module.exports = { NATIVE_SOURCE_LABEL, isNativeBasis, loadNativeLedgerReport, nativeLedgerReport, nativeReportDef };

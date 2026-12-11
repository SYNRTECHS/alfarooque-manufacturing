'use strict';

/* Cash Receipts — real SmartERP cash-receipt documents (ledger entry type
   'catch_receipt', SmartERP's own key for a cash receipt). Same local-first
   ledger source as Daily Move. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { getCashReceipts, getLedgerBranches } = require('@/lib/smartlifeTransactionAdapter');
const { parseReportQuery, reportErrorResponse } = require('@/lib/reportQuery');
const { nativeLedgerReport } = require('@/lib/nativeLedgerReports');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const parsed = parseReportQuery(req);
  if (parsed.error) return json({ error: parsed.error }, 400);
  /* ?basis=native: receipt vouchers recorded here (money received), the native counterpart of SmartLife's 'catch_receipt' entries. */
  const native = await nativeLedgerReport(req, sb, 'cash-receipts', parsed.query);
  if (native) return native;
  try {
    const [result, branches] = await Promise.all([
      getCashReceipts(sb, parsed.query),
      getLedgerBranches(sb).catch(() => []),
    ]);
    return json({ ...result, branches, filters: parsed.query });
  } catch (error) {
    return reportErrorResponse(json, error);
  }
}

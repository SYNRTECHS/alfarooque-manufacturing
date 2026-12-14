'use strict';

/* Database side of the receivables / payables ageing. Server-only: takes the service-role client. Read-only: one call
   to the stable function acc_report_aging (supabase/acc-schema-v23-native-reports.sql), the same call the Books
   Reports make; nothing is written. The rows are the register's (acc_document_register, v19), so the total equals the
   statements'. A database message never leaves this file (lib/bookReportsStore.js fromDb gives it a fixed text). */

const { ReportError, fromDb, today } = require('./bookReportsStore');
const { SIDES, buildAgeing, filterAgeing } = require('./ageing');

/* side: 'customer' | 'supplier'. as_of defaults to today in the company's time zone (UTC+3). */
async function ageing(sb, side, { as_of: asOf, q } = {}) {
  const cfg = SIDES[side];
  if (!cfg) throw new ReportError(400, 'INVALID_SIDE', 'Unknown ageing side.');
  const { data, error } = await sb.rpc('acc_report_aging', { p_side: cfg.docType, p_as_of: asOf || today() });
  if (error) throw fromDb(error);
  if (!data || !Array.isArray(data.documents)) throw new ReportError(500, 'REPORT_FAILED', 'The report could not be loaded.');
  return filterAgeing(buildAgeing(data), q);
}

module.exports = { ReportError, ageing };

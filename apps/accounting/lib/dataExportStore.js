'use strict';

/* Data export: the database calls. Server-only (service-role client). Reads one dataset of the catalogue in pages of
   1,000 (ordered by a unique key, so no row is skipped or repeated), refuses to go past the row limit rather than
   return a silent partial file, and writes one audit row per download. A database message never leaves this file. */

const e = require('./dataExport');

const { ExportError } = e;
const PAGE = 1000;

function fromDb(error) {
  const text = String((error && error.message) || '');
  if (error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(text))) {
    return new ExportError(503, 'DATASET_NOT_AVAILABLE', 'This dataset is not available in the database yet.');
  }
  if (error && error.code === 'NO_CONFIG') return new ExportError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/data-export] database error:', text);
  return new ExportError(500, 'EXPORT_FAILED', 'The export could not be prepared.');
}

/* { columns, rows, row_count } for a cleaned request. More rows than the limit is an error, never a cut-off file. */
async function readDataset(sb, req) {
  const { def, from, to, format } = req;
  const limit = format === 'xlsx' ? e.XLSX_MAX_ROWS : e.MAX_ROWS;
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    let q = sb.from(def.table).select('*');
    if (from) q = q.gte(def.dateColumn, from);
    if (to) q = q.lte(def.dateColumn, to);
    for (const col of def.order) q = q.order(col, { ascending: true });
    const { data, error } = await q.range(offset, offset + PAGE - 1);
    if (error) throw fromDb(error);
    rows.push(...(data || []));
    if (rows.length > limit) {
      throw new ExportError(413, 'TOO_MANY_ROWS', format === 'xlsx'
        ? `This selection has more than ${limit.toLocaleString('en-US')} rows, too many for an Excel file. Choose CSV or a shorter date range.`
        : `This selection has more than ${limit.toLocaleString('en-US')} rows. Choose a shorter date range.`);
    }
    if (!data || data.length < PAGE) break;
  }
  const columns = e.columnsOf(rows, def.drop || []);
  return { columns, rows, row_count: rows.length };
}

async function writeAudit(sb, req, rowCount, actor) {
  const { error } = await sb.from('acc_export_audit').insert({ dataset: req.key, format: req.format, row_count: rowCount,
    params: { from: req.from, to: req.to }, actor: actor || null });
  if (error) throw fromDb(error);
}

async function recent(sb, limit = 20) {
  const { data, error } = await sb.from('acc_export_audit').select('dataset,format,row_count,params,actor,at').order('at', { ascending: false }).range(0, limit - 1);
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return [];
    throw fromDb(error);
  }
  return data || [];
}

module.exports = { readDataset, writeAudit, recent, fromDb, PAGE };

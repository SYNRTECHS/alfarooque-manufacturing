'use strict';

/* Settings -> Data export. Administrators only. Downloads one dataset of the accounting books for the owner's own
   archive. Every download is written to the export log. Reads only; nothing is changed.

   GET                                                      the catalogue of datasets, the limits and the latest downloads
   GET ?dataset=<key>[&from=YYYY-MM-DD&to=YYYY-MM-DD][&format=csv|xlsx]    the file
   Tables that hold secrets (certificates, ZATCA keys, integration credentials, messages) are not in the catalogue. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const exp = require('@/lib/dataExport');
const store = require('@/lib/dataExportStore');
const { buildXlsx } = require('@/lib/sheets');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 300;

const actorOf = session => (session && (session.sub || session.id)) || null;
function fail(error) {
  if (error instanceof exp.ExportError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/data-export] failed:', error && error.message);
  return json({ error: 'The export failed.', code: 'EXPORT_FAILED' }, 500);
}

export async function GET(req) {
  const { response, session } = await requireAction(req, 'export');
  if (response) return response;
  if (session.role !== 'admin') return json({ error: 'Only an administrator can export data.', code: 'ADMIN_ONLY' }, 403);
  const q = Object.fromEntries(new URL(req.url).searchParams);
  try {
    const sb = getDb();
    if (!q.dataset) {
      return json({
        datasets: Object.entries(exp.DATASETS).map(([key, d]) => ({ key, en: d.en, ar: d.ar, dated: !!d.dateColumn, range_required: !!d.rangeRequired })),
        limits: { csv_rows: exp.MAX_ROWS, xlsx_rows: exp.XLSX_MAX_ROWS, range_days: exp.MAX_RANGE_DAYS },
        recent: await store.recent(sb),
      });
    }
    const request = exp.cleanRequest(q);
    const data = await store.readDataset(sb, request);
    const stamp = new Date().toISOString().slice(0, 10);
    const name = `${request.key}${request.from ? `_${request.from}` : ''}${request.to ? `_${request.to}` : ''}_${stamp}`;
    let body, type, ext;
    if (request.format === 'xlsx') {
      body = await buildXlsx({ sheetName: request.def.en.slice(0, 31), columns: data.columns.map(c => ({ key: c, header: c })),
        rows: data.rows.map(r => Object.fromEntries(data.columns.map(c => [c, r[c] !== null && typeof r[c] === 'object' ? JSON.stringify(r[c]) : r[c]]))) });
      type = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'; ext = 'xlsx';
    } else {
      body = exp.toCsv(data.columns, data.rows); type = 'text/csv; charset=utf-8'; ext = 'csv';
    }
    await store.writeAudit(sb, request, data.row_count, actorOf(session));
    return new Response(body, { status: 200, headers: {
      'Content-Type': type, 'Content-Disposition': `attachment; filename="${name}.${ext}"`, 'Cache-Control': 'no-store', 'X-Row-Count': String(data.row_count) } });
  } catch (error) { return fail(error); }
}

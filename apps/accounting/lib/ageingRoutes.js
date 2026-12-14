'use strict';

/* Request handler of the receivables and payables ageing, shared by two route files:

     GET /api/smartlife/customers/ageing?as_of=YYYY-MM-DD&q=              JSON   View   on Customers
     GET /api/smartlife/customers/ageing?as_of=&q=&format=xlsx&lang=ar    Excel  Export on Customers
     GET /api/smartlife/suppliers/ageing…                                 the same with the Suppliers module

   The URL decides the permission module (apps/shared/permissionRegistry.js moduleFromPath: /api/smartlife/customers/…
   -> customers, /api/smartlife/suppliers/… -> suppliers), beside the statements they tie to. The paths are not among
   the retired /api prefixes in middleware.js. Read-only. Every answer is JSON (or the workbook), also on failure, and
   a failure never carries database wording. Figures: lib/ageingStore.js; rows: lib/ageing.js. */

const store = require('./ageingStore');
const { SIDES, parseAgeingQuery, ageingTable } = require('./ageing');

function dependencies(deps) {
  const http = deps.json && deps.requireAction ? null : require('./http');
  return {
    json: deps.json || http.json,
    requireAction: deps.requireAction || http.requireAction,
    getDb: deps.getDb || (() => require('./db').getDb()),
  };
}

function failure(json, error) {
  if (error instanceof store.ReportError) return json({ error: error.message, code: error.code }, error.status);
  if (error && error.code === 'NO_CONFIG') return json({ error: 'The database connection is not configured.', code: 'NO_CONFIG' }, 503);
  console.error('[accounting/ageing] unexpected:', error && error.message);
  return json({ error: 'The report could not be loaded.', code: 'REPORT_FAILED' }, 500);
}

function createAgeingRoute(side, deps = {}) {
  if (!SIDES[side]) throw new Error(`Unknown ageing side: ${side}`);   // fails when the route file loads, not on the first request

  return async function GET(req) {
    const { json, requireAction, getDb } = dependencies(deps);
    const params = new URL(req.url).searchParams;
    const excel = params.get('format') === 'xlsx';
    const { response } = await requireAction(req, excel ? 'export' : 'view');
    if (response) return response;
    const query = parseAgeingQuery(params);
    if (query.error) return json({ error: query.error, code: 'INVALID_DATE' }, 400);
    try {
      const report = await store.ageing(getDb(), side, query);
      if (!excel) return json({ ageing: report });
      const lang = params.get('lang') === 'ar' ? 'ar' : 'en';
      const { buildTableWorkbook } = require('./reportExcel');
      const { xlsxResponse } = require('./sheets');
      const { INVOICE_COMPANY } = require('./invoiceCompany');
      const buffer = await buildTableWorkbook({ table: ageingTable(report, lang), companyName: lang === 'ar' ? INVOICE_COMPANY.name_ar : INVOICE_COMPANY.name_en, lang });
      /* ASCII file name: party names and the search text stay inside the workbook, never in a header. */
      return xlsxResponse(Buffer.from(buffer), `${SIDES[side].file}_${report.as_of}.xlsx`);
    } catch (error) { return failure(json, error); }
  };
}

module.exports = { createAgeingRoute };

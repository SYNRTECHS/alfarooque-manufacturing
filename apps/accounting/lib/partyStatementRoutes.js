'use strict';

/* Request handlers for the account statements, shared by the customer and supplier routes:
     GET /api/smartlife/customers/statement?party=&from=&to=              statement as JSON           (View on Customers)
     GET /api/smartlife/customers/statement?party=&from=&to=&format=xlsx  the same statement as Excel (Export on Customers)
     GET /api/smartlife/customers/statement/parties?q=&page=              party picker                (View on Customers)
   and the same under /api/smartlife/suppliers/… with the Suppliers module. Read-only. */

const { getDb } = require('./db');
const { json, requireAction } = require('./http');
const { SIDES, parseStatementQuery, parsePartiesQuery } = require('./partyStatement');
const store = require('./partyStatementStore');

function fail(error, fallback) {
  if (error instanceof store.StatementError) return json({ error: error.message }, error.status);
  console.error('[accounting/statements] unexpected:', error && error.message);
  return json({ error: fallback }, 500);
}

function statementHandler(side) {
  return async function GET(req) {
    const params = new URL(req.url).searchParams;
    const excel = params.get('format') === 'xlsx';
    const { response } = await requireAction(req, excel ? 'export' : 'view');
    if (response) return response;
    const query = parseStatementQuery(params);
    if (query.error) return json({ error: query.error }, 400);
    try {
      const statement = await store.statement(getDb(), side, query);
      if (!excel) return json({ statement });
      if (!statement.found) return json({ error: 'No documents are recorded for this party.' }, 404);
      const { buildStatementWorkbook } = require('./partyStatementExcel');
      const { xlsxResponse } = require('./sheets');
      const { INVOICE_COMPANY } = require('./invoiceCompany');
      const { buffer } = await buildStatementWorkbook({ statement, side, lang: params.get('lang') === 'ar' ? 'ar' : 'en', company: INVOICE_COMPANY });
      /* ASCII file name: the party name stays inside the workbook, never in a header. */
      return xlsxResponse(buffer, `${SIDES[side].file}_${statement.from || 'start'}_${statement.to || new Date().toISOString().slice(0, 10)}.xlsx`);
    } catch (error) { return fail(error, 'The statement could not be loaded.'); }
  };
}

function partiesHandler(side) {
  return async function GET(req) {
    const { response } = await requireAction(req, 'view');
    if (response) return response;
    try {
      return json(await store.parties(getDb(), side, parsePartiesQuery(new URL(req.url).searchParams)));
    } catch (error) { return fail(error, 'The party list could not be loaded.'); }
  };
}

module.exports = { statementHandler, partiesHandler };

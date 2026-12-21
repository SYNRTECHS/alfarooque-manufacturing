'use strict';

/* Budgets. Permission: the Financial Reports module (View to read, Add to create, Edit to change lines,
   Delete to remove a draft). Approving, closing and reopening a budget is for administrators only.

   GET                          the list of budgets
   GET ?id=<uuid>               one budget with its lines
   GET ?id=<uuid>&view=actual[&basis=native|combined][&format=xlsx][&lang=ar]   budget against actual, by month
   POST   {name, fiscal_year, notes}                       create a draft
   PUT    {id, name?, fiscal_year?, notes?, lines?}        change a draft (lines replace the draft's lines)
   PATCH  {id, status: approved|closed|draft, reason?}     move it along (administrators)
   DELETE ?id=<uuid>                                       delete a draft
   Every answer is JSON (or the workbook); a refusal carries a code and a fixed text. */

const { INVOICE_COMPANY } = require('@/lib/invoiceCompany');
const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const store = require('@/lib/budgetsStore');
const { BudgetError } = require('@/lib/budgets');
const { budgetTable } = require('@/lib/budgetTables');
const { buildTableWorkbook } = require('@/lib/reportExcel');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const actorOf = session => (session && (session.sub || session.id)) || null;

function fail(error) {
  if (error instanceof BudgetError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/budgets] failed:', error && error.message);
  return json({ error: 'The budget request failed.', code: 'BUDGET_FAILED' }, 500);
}

async function body(req) {
  try { return await req.json(); } catch (_) { throw new BudgetError(400, 'INVALID_JSON', 'The request body is not valid JSON.'); }
}

export async function GET(req) {
  const url = new URL(req.url);
  const id = (url.searchParams.get('id') || '').trim();
  const xlsx = url.searchParams.get('format') === 'xlsx';
  const { response } = await requireAction(req, xlsx ? 'export' : 'view');
  if (response) return response;
  try {
    const sb = getDb();
    if (!id) return json(await store.list(sb));
    if (!UUID.test(id)) return json({ error: 'Not a valid budget id.', code: 'INVALID_ID' }, 400);
    if (url.searchParams.get('view') !== 'actual') return json(await store.get(sb, id));
    const data = await store.vsActual(sb, id, { basis: url.searchParams.get('basis') || '' });
    if (!xlsx) return json(data);
    const lang = url.searchParams.get('lang') === 'ar' ? 'ar' : 'en';
    const buffer = await buildTableWorkbook({ table: budgetTable(data, lang), companyName: lang === 'ar' ? INVOICE_COMPANY.name_ar : INVOICE_COMPANY.name_en, lang });
    return new Response(buffer, { status: 200, headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="budget-${data.budget.fiscal_year}-vs-actual.xlsx"`, 'Cache-Control': 'no-store' } });
  } catch (error) { return fail(error); }
}

export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  try { return json({ budget: await store.create(getDb(), await body(req), actorOf(session)) }, 201); } catch (error) { return fail(error); }
}

export async function PUT(req) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  try {
    const b = await body(req);
    if (!UUID.test(String(b.id || ''))) return json({ error: 'Not a valid budget id.', code: 'INVALID_ID' }, 400);
    const sb = getDb();
    const actor = actorOf(session);
    const budget = await store.update(sb, b.id, b, actor);
    const saved = b.lines === undefined ? null : await store.saveLines(sb, b.id, b.lines, actor);
    return json({ budget, saved });
  } catch (error) { return fail(error); }
}

export async function PATCH(req) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  if (session.role !== 'admin') return json({ error: 'Only an administrator can approve, close or reopen a budget.', code: 'ADMIN_ONLY' }, 403);
  try {
    const b = await body(req);
    if (!UUID.test(String(b.id || ''))) return json({ error: 'Not a valid budget id.', code: 'INVALID_ID' }, 400);
    return json({ budget: await store.setStatus(getDb(), b.id, String(b.status || ''), actorOf(session), b.reason) });
  } catch (error) { return fail(error); }
}

export async function DELETE(req) {
  const { response, session } = await requireAction(req, 'delete');
  if (response) return response;
  try {
    const id = (new URL(req.url).searchParams.get('id') || '').trim();
    if (!UUID.test(id)) return json({ error: 'Not a valid budget id.', code: 'INVALID_ID' }, 400);
    await store.remove(getDb(), id, actorOf(session));
    return json({ ok: true });
  } catch (error) { return fail(error); }
}

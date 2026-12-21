'use strict';

/* Request handlers for vouchers, shared by the route files under app/api/receipts, app/api/payments and
   app/api/expenses, app/api/banking/transfers and app/api/journal-entries (no allocations or open documents there;
   a manual journal has no printable voucher, and posting one passes Manage on Journal Entries as p_allow_control). Each route file only names its kind; the URL decides the permission module
   (apps/shared/permissionRegistry.js moduleFromPath: /api/receipts -> receipts, /api/payments -> payments) and the
   handler decides the action:

     GET    /api/<kind>s?q=&status=&from=&to=&page=&pageSize=          list                       view
     GET    /api/<kind>s?format=xlsx&…                                  the filtered list as Excel export
     POST   /api/<kind>s                       (Idempotency-Key)        create a draft             add
     GET    /api/<kind>s/[id]                                           read (+ blockers of a draft) view
     PATCH  /api/<kind>s/[id]                  { …, expected_version }  update a draft             edit
     DELETE /api/<kind>s/[id]                                           delete a draft             delete
     POST   /api/<kind>s/[id]/post             { expected_version }     post                       post
     POST   /api/<kind>s/[id]/reverse          { reason, expected_version, date? }  reverse       reverse
     POST   /api/<kind>s/[id]/allocations      (Idempotency-Key) { expected_version, allocations }  payment
     GET    /api/<kind>s/[id]/attachments                               list files                 view
     POST   /api/<kind>s/[id]/attachments      multipart file, note     upload                     edit
     GET    /api/<kind>s/[id]/attachments/[attachmentId]                download                   view
     DELETE /api/<kind>s/[id]/attachments/[attachmentId]                remove (soft)              delete
     GET    /api/<kind>s/[id]/voucher                                   the printable voucher      view
     GET    /api/<kind>s/[id]/voucher/pdf                               the same page as a PDF     view
     GET    /api/<kind>s/open-documents?party=                          open documents of a party  view
     GET    /api/<kind>s/account-options                                cash/bank and line accounts view

   and the cash and bank accounts, under the Account Balances module (/api/banking is aliased to it):
     GET    /api/banking/money-accounts?as_of=                          balances and chart choices view
     POST   /api/banking/money-accounts                                 create                     manage
     PATCH  /api/banking/money-accounts        { id, … }                change, switch off/on      manage

   Every answer is JSON, also on failure, and never carries database wording. Rules: lib/vouchers.js; storage:
   lib/vouchersStore.js. */

const rules = require('./vouchers');
const attachmentRules = require('./attachments');
const { expandActions } = require('../../shared/permissionRegistry');

/* Whether the caller holds Manage on the request's module (from the authorization requireAction already made). Used
   only for manual journals: Manage lets one post to output VAT, input VAT and inventory (p_allow_control). */
const holdsManage = authorization => !!(authorization && authorization.permission !== undefined
  && expandActions(authorization.permission, !!authorization.admin).manage);

function dependencies(deps) {
  const http = deps.json && deps.requireAction ? null : require('./http');
  return {
    json: deps.json || http.json,
    requireAction: deps.requireAction || http.requireAction,
    getDb: deps.getDb || (() => require('./db').getDb()),
    store: deps.store || require('./vouchersStore'),
  };
}

function failure(json, error) {
  if (error instanceof rules.VoucherError) {
    return json({ error: error.message, code: error.code, ...(error.extra || {}) }, error.status);
  }
  if (error instanceof attachmentRules.AttachmentError) return json({ error: error.message, code: error.code }, error.status);
  /* lib/paymentVoucher.js (read by the print) answers with DocumentError: a status, a code and a safe message. */
  if (error && error.name === 'DocumentError' && Number.isInteger(error.status)) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/vouchers] unexpected:', error && error.message);
  return json({ error: rules.ERRORS.SERVER_ERROR[1], error_ar: rules.ERRORS.SERVER_ERROR[2], code: 'SERVER_ERROR' }, 500);
}

async function readBody(req) {
  try {
    const body = await req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch (_) { return {}; }
}
const header = (req, name) => (req.headers && typeof req.headers.get === 'function' ? req.headers.get(name) : null);
const paramsOf = async context => (await (context && context.params)) || {};

function createVoucherRoutes(kind, deps = {}) {
  const cfg = rules.kindConfig(kind); // an unknown kind fails when the route file loads, not on the first request

  /* Runs one handler: permission first, then the work; every failure becomes JSON. */
  function handler(action, work) {
    return async function routeHandler(req, context) {
      const d = dependencies(deps);
      const { response, session, authorization } = await d.requireAction(req, action);
      if (response) return response;
      try { return await work({ ...d, req, session, authorization, params: await paramsOf(context), actor: d.store.actorOf(session) }); }
      catch (error) { return failure(d.json, error); }
    };
  }

  /* GET list (view) or, with ?format=xlsx, the same filtered rows as an Excel file (export). */
  async function list(req, context) {
    const url = new URL(req.url);
    if (url.searchParams.get('format') === 'xlsx') return exportList(req, context);
    return handler('view', async ({ json, store, getDb }) => {
      const sb = getDb();
      const result = await store.listVouchers(sb, cfg.kind, url.searchParams);
      let capabilities = null;
      try { capabilities = await store.capabilities(sb); } catch (_) { capabilities = null; }
      return json({ ...result, capabilities });
    })(req, context);
  }

  const exportList = handler('export', async ({ req, store, getDb }) => {
    const url = new URL(req.url);
    const ar = url.searchParams.get('lang') === 'ar';
    const L = (en, arText) => (ar ? arText : en);
    const { vouchers } = await store.exportVouchers(getDb(), cfg.kind, url.searchParams);
    const status = s => (rules.STATUSES[s] ? (ar ? rules.STATUSES[s].ar : rules.STATUSES[s].en) : s);
    const { buildXlsx, xlsxResponse } = deps.sheets || require('./sheets');
    const buffer = await buildXlsx({
      sheetName: L(cfg.plural.en, cfg.plural.ar), rtl: ar,
      columns: [
        { key: 'number', header: L('Number', 'الرقم') }, { key: 'date', header: L('Date', 'التاريخ') },
        { key: 'party', header: cfg.ui.partyColumn ? L(cfg.ui.partyColumn.en, cfg.ui.partyColumn.ar) : L('Name', 'الاسم') },
        { key: 'mode', header: L('Against', 'مقابل') }, { key: 'money', header: L('Cash / bank account', 'حساب النقدية / البنك') }, { key: 'method', header: L('Payment method', 'طريقة الدفع') },
        { key: 'amount', header: L('Amount', 'المبلغ') }, { key: 'allocated', header: L('Allocated', 'المخصص') },
        { key: 'unallocated', header: L('On account', 'تحت الحساب') }, { key: 'status', header: L('Status', 'الحالة') },
        { key: 'reference', header: L('Reference', 'المرجع') }, { key: 'journal', header: L('Journal entry', 'رقم القيد') },
      ],
      rows: vouchers.map(v => ({
        number: v.voucher_number || L('Draft', 'مسودة'), date: v.voucher_date, party: v.party_name || '',
        mode: v.counterpart === 'party' ? L('Documents / advance', 'مستندات / دفعة مقدمة') : L('Accounts', 'حسابات'),
        money: [(ar && v.money_account_name_ar) || v.money_account_name, (ar && v.to_money_account_name_ar) || v.to_money_account_name].filter(Boolean).join(' → '),
        method: (ar && v.payment_method_name_ar) || v.payment_method_name || '',
        amount: Number(v.amount || 0),
        allocated: v.counterpart === 'party' ? Number(v.allocated || 0) : null, unallocated: v.counterpart === 'party' ? Number(v.unallocated || 0) : null,
        status: status(v.status), reference: v.reference || '', journal: v.journal_number || '',
      })),
    });
    return xlsxResponse(buffer, `${cfg.file}.xlsx`);
  });

  const create = handler('add', async ({ json, req, store, getDb, actor }) => {
    const body = await readBody(req);
    const doc = await store.saveDraft(getDb(), cfg.kind, body, actor, { headerKey: header(req, 'idempotency-key') });
    return json({ ...doc, replayed: !!doc.replayed }, doc.replayed ? 200 : 201);
  });

  const read = handler('view', async ({ json, store, getDb, params, authorization }) => (
    json(await store.getVoucher(getDb(), cfg.kind, params.id, { allowControl: cfg.shape === 'journal' && holdsManage(authorization) }))));

  const update = handler('edit', async ({ json, req, store, getDb, params, actor }) => {
    const body = await readBody(req);
    return json(await store.saveDraft(getDb(), cfg.kind, body, actor, { id: params.id }));
  });

  const remove = handler('delete', async ({ json, store, getDb, params, actor }) => json(await store.deleteDraft(getDb(), cfg.kind, params.id, actor)));

  const post = handler('post', async ({ json, req, store, getDb, params, actor, authorization }) => {
    const body = await readBody(req);
    const allowControl = cfg.shape === 'journal' && holdsManage(authorization);
    const doc = await store.postVoucher(getDb(), cfg.kind, params.id, body.expected_version, actor, allowControl);
    return json({ ...doc, replayed: !!(doc && doc.replayed) });
  });

  const reverse = handler('reverse', async ({ json, req, store, getDb, params, actor }) => {
    const body = await readBody(req);
    const doc = await store.reverseVoucher(getDb(), cfg.kind, params.id, body, actor);
    return json({ ...doc, replayed: !!(doc && doc.replayed) });
  });

  const allocate = handler('payment', async ({ json, req, store, getDb, params, actor }) => {
    const body = await readBody(req);
    const doc = await store.allocateVoucher(getDb(), cfg.kind, params.id, body, actor, header(req, 'idempotency-key'));
    return json({ ...doc, replayed: !!(doc && doc.replayed) });
  });

  const openDocuments = handler('view', async ({ json, req, store, getDb }) => {
    const party = new URL(req.url).searchParams.get('party');
    return json(await store.openDocuments(getDb(), cfg.kind, party));
  });

  const accountOptions = handler('view', async ({ json, store, getDb }) => json(await store.accountOptions(getDb(), cfg.kind)));

  const listFiles = handler('view', async ({ json, store, getDb, params }) => {
    const attachments = await store.listAttachments(getDb(), cfg.kind, params.id);
    return json({ attachments, limits: { max_bytes: attachmentRules.MAX_BYTES, types: attachmentRules.ALLOWED_TYPES } });
  });

  /* multipart/form-data: file (required), note (optional). The same file on the same voucher is stored once. */
  const upload = handler('edit', async ({ json, req, store, getDb, params, actor }) => {
    if (!/^multipart\/form-data/i.test(header(req, 'content-type') || '')) return json({ error: 'Send the file as multipart/form-data.', code: 'NO_FILE' }, 400);
    const declared = Number(header(req, 'content-length') || 0);
    if (declared > attachmentRules.MAX_REQUEST_BYTES) throw new attachmentRules.AttachmentError('FILE_TOO_LARGE');
    let form;
    try { form = await req.formData(); } catch (_) { throw new attachmentRules.AttachmentError('INVALID_FILE'); }
    const file = form.get('file');
    if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') throw new attachmentRules.AttachmentError('NO_FILE');
    if (file.size > attachmentRules.MAX_BYTES) throw new attachmentRules.AttachmentError('FILE_TOO_LARGE');
    const buffer = Buffer.from(await file.arrayBuffer());
    const checked = attachmentRules.checkUpload({ name: file.name, type: file.type, buffer });
    const note = attachmentRules.cleanNote(form.get('note'));
    const result = await store.addAttachment(getDb(), cfg.kind, params.id, checked, buffer, note, actor);
    return json(result, result.duplicate ? 200 : 201);
  });

  const download = handler('view', async ({ req, store, getDb, params }) => {
    const { meta, buffer } = await store.attachmentContent(getDb(), cfg.kind, params.id, params.attachmentId);
    const inline = new URL(req.url).searchParams.get('inline') === '1';
    return new Response(buffer, { status: 200, headers: { ...attachmentRules.downloadHeaders(meta, inline), 'Content-Length': String(buffer.length) } });
  });

  const removeFile = handler('delete', async ({ json, store, getDb, params, actor }) => (
    json({ deleted: true, ...(await store.removeAttachment(getDb(), cfg.kind, params.id, params.attachmentId, actor)) })));

  const voucher = handler('view', async ({ json, store, getDb, params }) => {
    const { INVOICE_COMPANY } = require('./invoiceCompany');
    return json({ voucher: await store.printData(getDb(), cfg.kind, params.id), company: INVOICE_COMPANY });
  });

  /* The print page rendered by the server's own browser (lib/pdf/renderPdfServer.js), so the file is the page. The
     voucher is read first: one that does not exist (or is a draft) answers JSON here instead of a print time-out. */
  const voucherPdf = handler('view', async ({ json, req, store, getDb, params }) => {
    const found = await store.printData(getDb(), cfg.kind, params.id);
    try {
      const render = deps.renderPdf || require('./pdf/renderPdfServer').renderUrlToPdfBuffer;
      const pageUrl = `${new URL(req.url).origin}${cfg.page}/${encodeURIComponent(params.id)}/voucher?pdf=1`;
      const buffer = await render(pageUrl, { cookieHeader: header(req, 'cookie') || '' });
      const name = String(found.number || 'voucher').replace(/[^A-Za-z0-9._-]/g, '_');
      return new Response(buffer, { status: 200, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${name}.pdf"`, 'Cache-Control': 'no-store' } });
    } catch (error) {
      console.error('[accounting/vouchers] pdf failed:', error && error.message);
      return json({ error: 'The PDF could not be generated. Use Print instead.', code: 'PDF_UNAVAILABLE' }, 503);
    }
  });

  const routes = {
    collection: { GET: list, POST: create },
    item: { GET: read, PATCH: update, DELETE: remove },
    post: { POST: post },
    reverse: { POST: reverse },
    accountOptions: { GET: accountOptions },
    attachments: { GET: listFiles, POST: upload },
    attachment: { GET: download, DELETE: removeFile },
  };
  /* Allocating to documents exists for party vouchers only; a printable voucher for the kinds that have one. */
  if (cfg.shape === 'party') Object.assign(routes, { allocations: { POST: allocate }, openDocuments: { GET: openDocuments } });
  if (cfg.print) Object.assign(routes, { voucher: { GET: voucher }, voucherPdf: { GET: voucherPdf } });
  return routes;
}

/* Cash and bank accounts (Account Balances module). */
function createMoneyAccountRoutes(deps = {}) {
  function handler(action, work) {
    return async function routeHandler(req) {
      const d = dependencies(deps);
      const { response, session } = await d.requireAction(req, action);
      if (response) return response;
      try { return await work({ ...d, req, actor: d.store.actorOf(session) }); }
      catch (error) { return failure(d.json, error); }
    };
  }
  const GET = handler('view', async ({ json, req, store, getDb }) => json(await store.moneyAccounts(getDb(), new URL(req.url).searchParams.get('as_of'))));
  const POST = handler('manage', async ({ json, req, store, getDb, actor }) => {
    const body = await readBody(req);
    const { id: _ignored, ...rest } = body;
    return json(await store.saveMoneyAccount(getDb(), rest, actor), 201);
  });
  const PATCH = handler('manage', async ({ json, req, store, getDb, actor }) => {
    const body = await readBody(req);
    if (!body.id) return json({ error: 'Cash or bank account not found.', code: 'NOT_FOUND' }, 404);
    return json(await store.saveMoneyAccount(getDb(), body, actor));
  });
  return { GET, POST, PATCH };
}

/* /api/banking itself (Account Balances module): GET the ledger balance of every cash and bank account (View). The old
   handler created rows of a legacy bank-account table directly; creating and changing a cash or bank account is
   /api/banking/money-accounts (Manage), so a write here answers 405 in JSON and touches nothing. */
function createBankingRoutes(deps = {}) {
  async function GET(req) {
    const d = dependencies(deps);
    const { response } = await d.requireAction(req, 'view');
    if (response) return response;
    try { return d.json(await d.store.balances(d.getDb(), new URL(req.url).searchParams.get('as_of'))); }
    catch (error) { return failure(d.json, error); }
  }
  async function POST() {
    const d = dependencies(deps);
    return d.json({ error: 'Cash and bank accounts are created and changed at /api/banking/money-accounts.', code: 'METHOD_NOT_ALLOWED' }, 405);
  }
  return { GET, POST };
}

module.exports = { createVoucherRoutes, createMoneyAccountRoutes, createBankingRoutes, failure };

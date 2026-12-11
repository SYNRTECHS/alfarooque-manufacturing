'use strict';

/* Request handlers for receipt and payment vouchers, shared by the four document routes. Each route file only names
   its scope, so the URL decides the permission module:
     /api/smartlife/sales-invoices/[id]/settlements/[paymentId]/voucher        'source-invoice'  (Sales Invoices)
     /api/smartlife/purchases/[id]/settlements/[paymentId]/voucher             'source-bill'     (Purchase Invoices)
     /api/invoices/[id]/payments/[paymentId]/voucher                           'invoice'         (Sales Invoices)
     /api/bills/[id]/payments/[paymentId]/voucher                              'bill'            (Purchase Invoices)
     …/voucher/pdf                                                             the same voucher as a PDF
   View on the module is enough to read and to print a voucher: it shows what the document's own screen already
   shows. Nothing here writes. Every answer is JSON, also on failure (the PDF answers JSON when it cannot be made).
   Rules: lib/paymentVoucher.js. */

const { getDb } = require('./db');
const { json, requireAction } = require('./http');
const { errorResponse } = require('./nativeDocuments');
const { loadVoucher, voucherPaths } = require('./paymentVoucher');
const { INVOICE_COMPANY } = require('./invoiceCompany');

/* GET: { voucher, company }. The page renders exactly this answer. */
function voucher(scope) {
  async function GET(req, { params }) {
    const { response } = await requireAction(req, 'view');
    if (response) return response;
    try {
      return json({ voucher: await loadVoucher(getDb(), scope, params.id, params.paymentId), company: INVOICE_COMPANY });
    } catch (error) { return errorResponse(json, error); }
  }
  return { GET };
}

/* GET: the voucher page printed by the server's own browser (lib/pdf/renderPdfServer.js), so the file is the page.
   The voucher is read first: a voucher that does not exist answers 404 here instead of a print time-out. */
function voucherPdf(scope) {
  async function GET(req, { params }) {
    const { response } = await requireAction(req, 'view');
    if (response) return response;
    let found;
    try { found = await loadVoucher(getDb(), scope, params.id, params.paymentId); }
    catch (error) { return errorResponse(json, error); }
    try {
      const { renderUrlToPdfBuffer } = require('./pdf/renderPdfServer');
      const pageUrl = `${new URL(req.url).origin}${voucherPaths(scope, params.id, params.paymentId).page}?pdf=1`;
      const buffer = await renderUrlToPdfBuffer(pageUrl, { cookieHeader: req.headers.get('cookie') || '' });
      const name = String(found.number || 'voucher').replace(/[^A-Za-z0-9._-]/g, '_');
      return new Response(buffer, { status: 200, headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="${name}.pdf"`, 'Cache-Control': 'no-store' } });
    } catch (error) {
      console.error('[payment-voucher] pdf failed:', error && error.message);
      return json({ error: 'The PDF could not be generated. Use Print instead.', code: 'PDF_UNAVAILABLE' }, 503);
    }
  }
  return { GET };
}

module.exports = { voucher, voucherPdf };

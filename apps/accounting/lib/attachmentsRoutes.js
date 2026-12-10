'use strict';

/* Request handlers for document attachments, shared by the four document routes:
     /api/invoices/[id]/attachments                    native sales invoice      (kind 'invoice')
     /api/bills/[id]/attachments                       native purchase bill      (kind 'bill')
     /api/smartlife/sales-invoices/[id]/attachments    imported sales invoice    (kind 'sales_invoice')
     /api/smartlife/purchases/[id]/attachments         imported purchase invoice (kind 'purchase_invoice')
   Each route file only names its kind, so the URL decides the permission module (Sales Invoices or Purchase Invoices)
   and the handler decides the action: View to list and download, Edit to upload, Delete to remove.
   A file is never given a public address: it is read from the database and streamed by the GET below. */

const { getDb } = require('./db');
const { json, requireAction } = require('./http');
const rules = require('./attachments');
const store = require('./attachmentsStore');

function fail(error) {
  if (error instanceof rules.AttachmentError) return json({ error: error.message, code: error.code }, error.status);
  console.error('[accounting/attachments] unexpected:', error && error.message);
  return json({ error: 'The attachment request could not be completed.' }, 500);
}

function collection(kind) {
  /* GET: the live attachments of the document, newest first (no file bytes). */
  async function GET(req, { params }) {
    const { response } = await requireAction(req, 'view');
    if (response) return response;
    try {
      const attachments = await store.list(getDb(), rules.scopeOf(kind, params.id));
      return json({ attachments, limits: { max_bytes: rules.MAX_BYTES, types: rules.ALLOWED_TYPES } });
    } catch (error) { return fail(error); }
  }

  /* POST multipart/form-data: file (required), note (optional). The same file on the same document is stored once:
     a repeat answers 200 with duplicate:true and the existing row; a new file answers 201. */
  async function POST(req, { params }) {
    const { response, session } = await requireAction(req, 'edit');
    if (response) return response;
    try {
      const scope = rules.scopeOf(kind, params.id);
      if (!/^multipart\/form-data/i.test(req.headers.get('content-type') || '')) return json({ error: 'Send the file as multipart/form-data.', code: 'NO_FILE' }, 400);
      /* Refuse an oversized request before reading it; the real size is checked again on the bytes. */
      const declared = Number(req.headers.get('content-length') || 0);
      if (declared > rules.MAX_REQUEST_BYTES) throw new rules.AttachmentError('FILE_TOO_LARGE');
      let form;
      try { form = await req.formData(); } catch (_) { throw new rules.AttachmentError('INVALID_FILE'); }
      const file = form.get('file');
      if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') throw new rules.AttachmentError('NO_FILE');
      if (file.size > rules.MAX_BYTES) throw new rules.AttachmentError('FILE_TOO_LARGE');
      const buffer = Buffer.from(await file.arrayBuffer());
      const checked = rules.checkUpload({ name: file.name, type: file.type, buffer });
      const note = rules.cleanNote(form.get('note'));
      const sb = getDb();
      if (!(await store.documentExists(sb, scope))) throw new rules.AttachmentError('NOT_FOUND');
      const result = await store.add(sb, scope, checked, buffer, note, session.sub || session.id || null);
      return json(result, result.duplicate ? 200 : 201);
    } catch (error) { return fail(error); }
  }

  return { GET, POST };
}

function item(kind) {
  /* GET: the file itself. Always a download unless ?inline=1 on a raster image. */
  async function GET(req, { params }) {
    const { response } = await requireAction(req, 'view');
    if (response) return response;
    try {
      const scope = rules.scopeOf(kind, params.id);
      if (!rules.UUID.test(String(params.attachmentId || ''))) throw new rules.AttachmentError('NOT_FOUND');
      const { meta, buffer } = await store.content(getDb(), scope, params.attachmentId);
      const inline = new URL(req.url).searchParams.get('inline') === '1';
      return new Response(buffer, { status: 200, headers: { ...rules.downloadHeaders(meta, inline), 'Content-Length': String(buffer.length) } });
    } catch (error) { return fail(error); }
  }

  /* DELETE: soft delete. The row and its bytes stay in the database, marked with who removed it and when. */
  async function DELETE(req, { params }) {
    const { response, session } = await requireAction(req, 'delete');
    if (response) return response;
    try {
      const scope = rules.scopeOf(kind, params.id);
      if (!rules.UUID.test(String(params.attachmentId || ''))) throw new rules.AttachmentError('NOT_FOUND');
      const result = await store.remove(getDb(), scope, params.attachmentId, session.sub || session.id || null);
      return json({ deleted: true, ...result });
    } catch (error) { return fail(error); }
  }

  return { GET, DELETE };
}

module.exports = { collection, item };

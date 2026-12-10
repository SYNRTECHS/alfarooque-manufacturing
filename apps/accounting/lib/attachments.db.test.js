'use strict';

/* Attachment table rules and functions (migration v16) against a real, disposable, in-process Postgres (PGlite).
   The limits are enforced by the database itself, so they hold even for a caller that skips lib/attachments.js.
   Two uploads at the same moment are covered on the isolated Postgres instead: PGlite has a single connection. */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { PGlite, read, freshDb, withAdjustmentNotes, call, rejects, n, invoicePayload, billPayload, ACTOR } = require('./nativeDbTestkit');

const skip = PGlite ? false : 'PGlite is not installed';
const PDF = Buffer.from('%PDF-1.7\nstatement\n%%EOF\n');
const b64 = buffer => buffer.toString('base64');
const sha = buffer => crypto.createHash('sha256').update(buffer).digest('hex');
const OTHER = '00000000-0000-4000-8000-0000000000bb';

async function db0() {
  const db = await withAdjustmentNotes(await freshDb());
  await db.exec(`
    create table erp_smartlife_journal_entries (tenant_id text default 'alfarooque', source_system text default 'smartlife', entry_id text, entry_date date, fiscal_year text);
    create table erp_smartlife_journal_lines (tenant_id text default 'alfarooque', source_system text default 'smartlife', entry_id text, side text, value numeric, account_id text, account_number text);
    alter table erp_financial_source_records add column if not exists raw_payload jsonb not null default '{}'::jsonb;`);
  await db.exec(read('acc-schema-v13-source-payment-history.sql'));
  await db.exec(read('acc-schema-v14-credits-refunds.sql'));
  await db.exec(read('acc-schema-v16-statements-attachments.sql'));
  await db.exec(read('acc-schema-v16-statements-attachments.sql'));   // re-runnable
  const invoice = (await call(db, 'acc_save_invoice', invoicePayload(), ACTOR)).invoice;
  const bill = (await call(db, 'acc_save_bill', billPayload(), ACTOR)).bill;
  const record = (await db.query(`insert into erp_financial_source_records (tenant_id, source_system, record_type, external_id, party_name, total_amount)
                                  values ('alfarooque', 'smartlife', 'sales_invoice', '2036', 'Imported customer', 100) returning id`)).rows[0].id;
  return { db, invoice, bill, record };
}
const add = (db, scope, buffer = PDF, over = {}) => db.query('select acc_attachment_add($1::jsonb, $2, $3, $4, $5, $6) as r',
  [JSON.stringify(scope), over.name ?? 'scan.pdf', over.type ?? 'application/pdf', over.base64 ?? b64(buffer), over.note ?? null, over.actor ?? ACTOR]).then(r => r.rows[0].r);
const audits = (db, action) => db.query('select doc_type, doc_id, actor, detail from acc_document_audit where action = $1 order by id', [action]).then(r => r.rows);

test('upload stores the bytes once per document, with size and hash computed by the database, and an audit row', { skip }, async () => {
  const { db, invoice, bill } = await db0();
  const scope = { kind: 'invoice', id: invoice.id };
  const first = await add(db, scope, PDF, { note: '  signed copy ' });
  assert.equal(first.duplicate, false);
  assert.deepEqual([first.attachment.file_name, first.attachment.content_type, first.attachment.byte_size, first.attachment.sha256, first.attachment.note, first.attachment.uploaded_by],
    ['scan.pdf', 'application/pdf', PDF.length, sha(PDF), 'signed copy', ACTOR]);
  assert.equal('content' in first.attachment, false, 'the row is returned without its bytes');

  /* The same file again, under another name and by another user: no second row, the first is returned. */
  const again = await add(db, scope, PDF, { name: 'copy of scan.pdf', actor: OTHER });
  assert.deepEqual([again.duplicate, again.attachment.id, again.attachment.file_name], [true, first.attachment.id, 'scan.pdf']);
  assert.equal(await n(db, 'select count(*) n from acc_attachments'), 1);
  assert.equal((await audits(db, 'attachment_upload')).length, 1, 'a duplicate upload writes no second audit row');

  /* The same bytes on another document are that document's own attachment. */
  const onBill = await add(db, { kind: 'bill', id: bill.id });
  assert.equal(onBill.duplicate, false);
  assert.notEqual(onBill.attachment.id, first.attachment.id);
  const rows = await audits(db, 'attachment_upload');
  assert.deepEqual(rows.map(r => [r.doc_type, r.doc_id, r.actor, r.detail.attachment_id, r.detail.sha256, r.detail.byte_size]),
    [['invoice', invoice.id, ACTOR, first.attachment.id, sha(PDF), PDF.length], ['bill', bill.id, ACTOR, onBill.attachment.id, sha(PDF), PDF.length]]);

  /* Download returns exactly the stored bytes, and only through the document it belongs to. */
  const got = (await db.query('select acc_attachment_content($1::jsonb, $2) as r', [JSON.stringify(scope), first.attachment.id])).rows[0].r;
  assert.equal(Buffer.compare(Buffer.from(got.content_base64, 'base64'), PDF), 0);
  assert.deepEqual([got.file_name, got.content_type, got.byte_size, got.sha256], ['scan.pdf', 'application/pdf', PDF.length, sha(PDF)]);
  assert.equal((await db.query('select acc_attachment_content($1::jsonb, $2) as r', [JSON.stringify({ kind: 'bill', id: bill.id }), first.attachment.id])).rows[0].r, null,
    'an invoice attachment cannot be read through a bill');
});

test('imported SmartLife documents take attachments by record type and SmartLife id', { skip }, async () => {
  const { db, record } = await db0();
  const scope = { kind: 'sales_invoice', id: '2036' };
  const a = await add(db, scope);
  assert.deepEqual([a.duplicate, a.attachment.record_type, a.attachment.external_id, a.attachment.invoice_id, a.attachment.bill_id], [false, 'sales_invoice', '2036', null, null]);
  assert.equal((await add(db, scope)).duplicate, true);
  const [audit] = await audits(db, 'attachment_upload');
  assert.deepEqual([audit.doc_type, audit.doc_id, audit.detail.source, audit.detail.record_type, audit.detail.external_id], ['invoice', record, 'smartlife', 'sales_invoice', '2036'],
    'the audit row names the source record');
  /* The same SmartLife id as a purchase is another document, and one that does not exist. */
  await rejects(add(db, { kind: 'purchase_invoice', id: '2036' }), 'NOT_FOUND');
  await rejects(add(db, { kind: 'sales_invoice', id: '9999' }), 'NOT_FOUND');
  assert.equal((await db.query('select acc_attachment_content($1::jsonb, $2) as r', [JSON.stringify({ kind: 'purchase_invoice', id: '2036' }), a.attachment.id])).rows[0].r, null);
});

test('the database refuses what the limits forbid', { skip }, async () => {
  const { db, invoice } = await db0();
  const scope = { kind: 'invoice', id: invoice.id };
  await rejects(add(db, scope, PDF, { type: 'text/html' }), 'FILE_TYPE_NOT_ALLOWED');
  await rejects(add(db, scope, PDF, { type: 'image/svg+xml' }), 'FILE_TYPE_NOT_ALLOWED');
  await rejects(add(db, scope, PDF, { type: 'application/x-msdownload' }), 'FILE_TYPE_NOT_ALLOWED');
  await rejects(add(db, scope, Buffer.alloc(0)), 'FILE_EMPTY');
  await rejects(add(db, scope, PDF, { base64: '!!! not base64 !!!' }), 'INVALID_FILE');
  await rejects(add(db, scope, PDF, { name: '   ' }), 'INVALID_FILE_NAME');
  await rejects(add(db, scope, PDF, { name: '../secret.pdf' }), 'INVALID_FILE_NAME');
  await rejects(add(db, scope, PDF, { name: 'a\\b.pdf' }), 'INVALID_FILE_NAME');
  await rejects(add(db, scope, PDF, { name: 'line\nbreak.pdf' }), 'INVALID_FILE_NAME');
  await rejects(add(db, scope, PDF, { name: 'x'.repeat(201) }), 'INVALID_FILE_NAME');
  await rejects(add(db, scope, PDF, { note: 'x'.repeat(501) }), 'NOTE_TOO_LONG');
  await rejects(add(db, { kind: 'payment', id: invoice.id }), 'INVALID_ATTACHMENT_TARGET');
  await rejects(add(db, { kind: 'invoice', id: 'not-a-uuid' }), 'NOT_FOUND');
  await rejects(add(db, { kind: 'invoice', id: OTHER }), 'NOT_FOUND');
  /* 4 MB exactly is stored; one byte more is refused. */
  const atLimit = Buffer.alloc(4 * 1024 * 1024, 0x41);
  assert.equal((await add(db, scope, atLimit, { name: 'limit.txt', type: 'text/plain' })).attachment.byte_size, 4194304);
  await rejects(add(db, scope, Buffer.alloc(4 * 1024 * 1024 + 1, 0x41), { name: 'over.txt', type: 'text/plain' }), 'FILE_TOO_LARGE');
  assert.equal(await n(db, 'select count(*) n from acc_attachments'), 1);
  assert.equal(await n(db, "select count(*) n from acc_document_audit where action = 'attachment_upload'"), 1, 'refused uploads leave no audit row');
});

test('the table itself enforces scope, size, type, name and hash for a direct insert', { skip }, async () => {
  const { db, invoice, bill } = await db0();
  const insert = (over = {}) => {
    const row = { invoice_id: invoice.id, bill_id: null, record_type: null, external_id: null, file_name: 'a.pdf', content_type: 'application/pdf',
      byte_size: PDF.length, sha256: sha(PDF), content: PDF, ...over };
    return db.query(`insert into acc_attachments (invoice_id, bill_id, record_type, external_id, file_name, content_type, byte_size, sha256, content)
                     values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [row.invoice_id, row.bill_id, row.record_type, row.external_id, row.file_name, row.content_type, row.byte_size, row.sha256, row.content]);
  };
  const violates = (promise, constraint) => assert.rejects(promise, error => { assert.match(String(error.message), new RegExp(constraint)); return true; });
  await violates(insert({ bill_id: bill.id }), 'acc_attachments_scope_chk');                                  // two documents
  await violates(insert({ invoice_id: null }), 'acc_attachments_scope_chk');                                  // no document
  await violates(insert({ invoice_id: null, external_id: '1' }), 'acc_attachments_scope_chk');                // SmartLife id without its type
  await violates(insert({ invoice_id: null, external_id: '1', record_type: 'payment' }), 'acc_attachments_record_type_check');
  await violates(insert({ content_type: 'text/html' }), 'acc_attachments_content_type_check');
  await violates(insert({ byte_size: PDF.length + 1 }), 'acc_attachments_size_chk');                          // declared size is not the real size
  await violates(insert({ sha256: 'a'.repeat(64) }), 'acc_attachments_hash_chk');                             // declared hash is not the real hash
  await violates(insert({ sha256: 'XYZ' }), 'acc_attachments_(sha256_check|hash_chk)');                       // either check refuses it
  await violates(insert({ file_name: 'dir/a.pdf' }), 'acc_attachments_file_name_check');
  await violates(insert({ file_name: '' }), 'acc_attachments_file_name_check');
  const big = Buffer.alloc(4 * 1024 * 1024 + 1, 0x41);
  await violates(insert({ content: big, byte_size: big.length, sha256: sha(big), content_type: 'text/plain' }), 'acc_attachments_byte_size_check');
  await violates(insert({ invoice_id: OTHER }), 'acc_attachments_invoice_id_fkey');
  assert.equal(await n(db, 'select count(*) n from acc_attachments'), 0);
  await insert();
  await violates(insert({ file_name: 'again.pdf' }), 'acc_attachments_invoice_file_uk');                      // same file, same document
  assert.equal(await n(db, "select count(*) n from pg_class where relname = 'acc_attachments' and relrowsecurity"), 1, 'row level security is on');
});

test('delete is a soft delete with an audit row; the file can then be attached again', { skip }, async () => {
  const { db, invoice, bill } = await db0();
  const scope = { kind: 'invoice', id: invoice.id };
  const a = (await add(db, scope)).attachment;
  const del = (s, id, actor = OTHER) => db.query('select acc_attachment_delete($1::jsonb, $2, $3) as r', [JSON.stringify(s), id, actor]).then(r => r.rows[0].r);

  await rejects(del({ kind: 'bill', id: bill.id }, a.id), 'NOT_FOUND');                                        // not through another document
  await rejects(del(scope, OTHER), 'NOT_FOUND');
  const removed = await del(scope, a.id);
  assert.equal(removed.replayed, false);
  assert.ok(removed.attachment.deleted_at);
  assert.equal(removed.attachment.deleted_by, OTHER);
  assert.equal((await del(scope, a.id)).replayed, true, 'a second delete changes nothing');
  const kept = (await db.query('select deleted_by, octet_length(content) as size from acc_attachments where id = $1', [a.id])).rows[0];
  assert.deepEqual([kept.deleted_by, kept.size], [OTHER, PDF.length], 'the row and its bytes stay, marked deleted');
  const rows = await audits(db, 'attachment_delete');
  assert.deepEqual(rows.map(r => [r.doc_type, r.doc_id, r.actor, r.detail.attachment_id, r.detail.file_name]), [['invoice', invoice.id, OTHER, a.id, 'scan.pdf']]);
  assert.equal((await db.query('select acc_attachment_content($1::jsonb, $2) as r', [JSON.stringify(scope), a.id])).rows[0].r, null, 'a deleted file is no longer served');

  const again = await add(db, scope);
  assert.equal(again.duplicate, false);
  assert.notEqual(again.attachment.id, a.id);
  assert.equal(await n(db, 'select count(*) n from acc_attachments'), 2);
  assert.equal(await n(db, 'select count(*) n from acc_attachments where deleted_at is null'), 1);
});

test('deleting a draft document removes its attachments with it', { skip }, async () => {
  const { db, invoice } = await db0();
  await add(db, { kind: 'invoice', id: invoice.id });
  await call(db, 'acc_delete_draft_invoice', invoice.id, ACTOR);
  assert.equal(await n(db, 'select count(*) n from acc_invoices where id = $1', [invoice.id]), 0);
  assert.equal(await n(db, 'select count(*) n from acc_attachments'), 0);
});

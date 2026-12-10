'use strict';

/* Upload validation for document attachments: real size, type checked against the bytes, safe names and headers. */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { MAX_BYTES, ALLOWED_TYPES, AttachmentError, mapDbError, sanitizeFileName, sniffKind, claimedType, checkUpload, cleanNote,
  contentDisposition, downloadHeaders, scopeOf, formatBytes } = require('./attachments');

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 2)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WEBPVP8 '), Buffer.alloc(24, 3)]);
const zip = names => Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(26, 0), ...names.map(n => Buffer.from(n)), Buffer.from([0x50, 0x4b, 0x05, 0x06])]);
const XLSX_BYTES = zip(['[Content_Types].xml', 'xl/workbook.xml']);
const DOCX_BYTES = zip(['[Content_Types].xml', 'word/document.xml']);
const CSV = Buffer.from('رقم,المبلغ\n1,100.50\n', 'utf8');
const code = fn => { try { fn(); } catch (e) { assert.ok(e instanceof AttachmentError, String(e)); return e.code; } return 'accepted'; };

test('each allowed type is recognised from its bytes', () => {
  assert.deepEqual([PDF, PNG, JPEG, WEBP, XLSX_BYTES, DOCX_BYTES, CSV, Buffer.from('plain note')].map(sniffKind), ['pdf', 'png', 'jpeg', 'webp', 'xlsx', 'docx', 'text', 'text']);
  assert.equal(sniffKind(zip(['evil.exe'])), 'zip', 'a ZIP that is not an Office file is only a ZIP');
  assert.equal(sniffKind(zip(['[Content_Types].xml', 'ppt/presentation.xml'])), 'zip');
  assert.equal(sniffKind(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00])), null, 'a Windows program is unknown binary');
  assert.equal(sniffKind(Buffer.from([0x74, 0x65, 0x00, 0x74])), null, 'text with a NUL byte is not text');
  assert.equal(sniffKind(Buffer.from([0xc3, 0x28])), null, 'invalid UTF-8 is not text');
  assert.equal(sniffKind(Buffer.alloc(0)), null);
  assert.equal(ALLOWED_TYPES.length, 8);
});

test('a valid upload is accepted with its real size, canonical type and hash', () => {
  const cases = [['scan.pdf', 'application/pdf', PDF], ['photo.PNG', 'image/png', PNG], ['photo.jpg', 'image/jpeg', JPEG], ['photo.jpeg', 'image/jpeg', JPEG],
    ['pic.webp', 'image/webp', WEBP], ['sheet.xlsx', XLSX, XLSX_BYTES], ['letter.docx', DOCX, DOCX_BYTES], ['rows.csv', 'text/csv', CSV], ['note.txt', 'text/plain', Buffer.from('hello')]];
  for (const [name, type, buffer] of cases) {
    const r = checkUpload({ name, type, buffer });
    assert.deepEqual([r.content_type, r.byte_size, r.sha256], [type, buffer.length, crypto.createHash('sha256').update(buffer).digest('hex')], name);
  }
});

test('the browser type is not trusted: generic types fall back to the extension, and the bytes decide', () => {
  /* Windows with Excel installed reports a .csv as an Excel sheet; some browsers send nothing at all. */
  assert.equal(checkUpload({ name: 'rows.csv', type: 'application/vnd.ms-excel', buffer: CSV }).content_type, 'text/csv');
  assert.equal(checkUpload({ name: 'scan.pdf', type: '', buffer: PDF }).content_type, 'application/pdf');
  assert.equal(checkUpload({ name: 'scan.pdf', type: 'application/octet-stream', buffer: PDF }).content_type, 'application/pdf');
  assert.equal(checkUpload({ name: 'photo.jpg', type: 'image/jpg', buffer: JPEG }).content_type, 'image/jpeg');
  assert.equal(checkUpload({ name: 'note.txt', type: 'text/plain; charset=utf-8', buffer: Buffer.from('x') }).content_type, 'text/plain');
  assert.deepEqual(claimedType('a.pdf', 'text/html'), { type: null, byExtension: 'application/pdf' });
});

test('mismatches are refused: content against type, type against extension', () => {
  assert.equal(code(() => checkUpload({ name: 'invoice.pdf', type: 'application/pdf', buffer: PNG })), 'FILE_TYPE_MISMATCH', 'a PNG named .pdf');
  assert.equal(code(() => checkUpload({ name: 'invoice.pdf', type: 'application/pdf', buffer: Buffer.from('<html><script>alert(1)</script></html>') })), 'FILE_TYPE_MISMATCH', 'HTML named .pdf');
  assert.equal(code(() => checkUpload({ name: 'photo.png', type: 'image/png', buffer: Buffer.from([0x4d, 0x5a, 0x90, 0x00]) })), 'FILE_TYPE_MISMATCH', 'a program named .png');
  assert.equal(code(() => checkUpload({ name: 'report.pdf', type: 'image/png', buffer: PNG })), 'FILE_TYPE_MISMATCH', 'extension and declared type disagree');
  assert.equal(code(() => checkUpload({ name: 'sheet.xlsx', type: XLSX, buffer: DOCX_BYTES })), 'FILE_TYPE_MISMATCH', 'a Word file named .xlsx');
  assert.equal(code(() => checkUpload({ name: 'sheet.xlsx', type: XLSX, buffer: zip(['run.exe']) })), 'FILE_TYPE_MISMATCH', 'a plain ZIP named .xlsx');
  assert.equal(code(() => checkUpload({ name: 'note.txt', type: 'text/plain', buffer: PDF })), 'FILE_TYPE_MISMATCH', 'a PDF named .txt');
  assert.equal(code(() => checkUpload({ name: 'rows.csv', type: 'text/csv', buffer: Buffer.from([0x00, 0x01, 0x02]) })), 'FILE_TYPE_MISMATCH', 'binary named .csv');
});

test('types outside the allow-list are refused whatever they contain', () => {
  for (const [name, type] of [['page.html', 'text/html'], ['pic.svg', 'image/svg+xml'], ['run.exe', 'application/x-msdownload'], ['a.zip', 'application/zip'],
    ['old.xls', 'application/vnd.ms-excel'], ['script.js', 'text/javascript'], ['noextension', 'application/pdf'], ['x.pdf', 'text/html']]) {
    assert.equal(code(() => checkUpload({ name, type, buffer: PDF })), 'FILE_TYPE_NOT_ALLOWED', name);
  }
});

test('size is the size of the bytes: empty and oversized files are refused, exactly 4 MB is accepted', () => {
  assert.equal(MAX_BYTES, 4 * 1024 * 1024);
  const atLimit = Buffer.concat([PDF, Buffer.alloc(MAX_BYTES - PDF.length, 0x20)]);
  assert.equal(checkUpload({ name: 'big.pdf', type: 'application/pdf', buffer: atLimit }).byte_size, MAX_BYTES);
  assert.equal(code(() => checkUpload({ name: 'big.pdf', type: 'application/pdf', buffer: Buffer.concat([atLimit, Buffer.from(' ')]) })), 'FILE_TOO_LARGE');
  assert.equal(code(() => checkUpload({ name: 'empty.pdf', type: 'application/pdf', buffer: Buffer.alloc(0) })), 'FILE_EMPTY');
  assert.equal(code(() => checkUpload({ name: 'none.pdf', type: 'application/pdf' })), 'NO_FILE');
  assert.equal(new AttachmentError('FILE_TOO_LARGE').status, 413);
  assert.equal(new AttachmentError('FILE_TYPE_MISMATCH').status, 415);
});

test('file names are rebuilt: no path, no control or direction-override characters, bounded length', () => {
  assert.equal(sanitizeFileName('C:\\Users\\me\\Desktop\\scan 01.pdf'), 'scan 01.pdf');
  assert.equal(sanitizeFileName('../../etc/passwd.txt'), 'passwd.txt');
  assert.equal(sanitizeFileName('  quote  <final>:"v2"|?*.pdf '), 'quote _final___v2____.pdf');
  assert.equal(sanitizeFileName('line\r\nbreak\u0000.pdf'), 'linebreak.pdf');
  assert.equal(sanitizeFileName('invoice\u202Efdp.exe'), 'invoicefdp.exe', 'a right-to-left override cannot disguise the extension');
  assert.equal(sanitizeFileName('فاتورة مبيعات ١٢٣.pdf'), 'فاتورة مبيعات ١٢٣.pdf', 'Arabic names are kept');
  assert.equal(sanitizeFileName('...hidden.pdf...'), 'hidden.pdf');
  assert.equal(sanitizeFileName('   '), '');
  assert.equal(sanitizeFileName('..'), '');
  assert.equal(sanitizeFileName(null), '');
  const long = sanitizeFileName('a'.repeat(400) + '.pdf');
  assert.equal(long.length, 150);
  assert.ok(long.endsWith('.pdf'), 'the extension survives truncation');
  assert.equal(code(() => checkUpload({ name: '///', type: 'application/pdf', buffer: PDF })), 'INVALID_FILE_NAME');
  assert.equal(checkUpload({ name: 'a/b\\c.pdf', type: 'application/pdf', buffer: PDF }).file_name, 'c.pdf');
  /* The disguised program is refused for its real extension. */
  assert.equal(code(() => checkUpload({ name: 'invoice\u202Efdp.exe', type: 'application/pdf', buffer: PDF })), 'FILE_TYPE_NOT_ALLOWED');
});

test('download headers: attachment by default, inline only for images, never sniffed, header-safe names', () => {
  const pdf = downloadHeaders({ file_name: 'scan.pdf', content_type: 'application/pdf' }, true);
  assert.match(pdf['Content-Disposition'], /^attachment; /, 'a PDF is never inline, even when asked');
  assert.equal(pdf['X-Content-Type-Options'], 'nosniff');
  assert.equal(pdf['Content-Security-Policy'], "default-src 'none'; sandbox");
  assert.equal(pdf['Cache-Control'], 'private, no-store');
  assert.match(downloadHeaders({ file_name: 'p.png', content_type: 'image/png' }, true)['Content-Disposition'], /^inline; /);
  assert.match(downloadHeaders({ file_name: 'p.png', content_type: 'image/png' }, false)['Content-Disposition'], /^attachment; /);
  for (const type of [XLSX, DOCX, 'text/csv', 'text/plain']) assert.match(downloadHeaders({ file_name: 'f', content_type: type }, true)['Content-Disposition'], /^attachment; /, type);
  assert.equal(downloadHeaders({ file_name: 'n.txt', content_type: 'text/plain' })['Content-Type'], 'text/plain; charset=utf-8');
  assert.equal(downloadHeaders({ file_name: 'x.html', content_type: 'text/html' }, true)['Content-Type'], 'application/octet-stream', 'an unexpected stored type is served as opaque bytes');

  const arabic = contentDisposition('فاتورة 1.pdf', false);
  assert.match(arabic, /^attachment; filename="[\x20-\x7e]+"; filename\*=UTF-8''[A-Za-z0-9%._-]+$/, 'ASCII fallback plus an encoded UTF-8 name');
  assert.equal(decodeURIComponent(arabic.split("filename*=UTF-8''")[1]), 'فاتورة 1.pdf');
  const hostile = contentDisposition('a"b\r\nSet-Cookie: x=1;.pdf', false);
  assert.equal(/[\r\n]/.test(hostile), false, 'no header injection');
  assert.equal((hostile.match(/"/g) || []).length, 2, 'the quoted name cannot be closed early');
});

test('scope, notes, database errors and sizes', () => {
  assert.deepEqual(scopeOf('invoice', '00000000-0000-4000-8000-0000000000aa'), { kind: 'invoice', id: '00000000-0000-4000-8000-0000000000aa' });
  assert.deepEqual(scopeOf('sales_invoice', ' 2036 '), { kind: 'sales_invoice', id: '2036' });
  assert.equal(code(() => scopeOf('invoice', '2036')), 'NOT_FOUND', 'a native id must be a UUID');
  assert.equal(code(() => scopeOf('purchase_invoice', "1' or '1'='1")), 'NOT_FOUND');
  assert.equal(code(() => scopeOf('payment', '1')), 'INVALID_ATTACHMENT_TARGET');
  assert.equal(cleanNote('  signed copy \u0000 '), 'signed copy');
  assert.equal(cleanNote(''), null);
  assert.equal(code(() => cleanNote('x'.repeat(501))), 'NOTE_TOO_LONG');
  assert.equal(mapDbError({ message: 'ACC:FILE_TOO_LARGE' }).status, 413);
  assert.equal(mapDbError({ message: 'ACC:NOT_FOUND' }).status, 404);
  assert.equal(mapDbError({ message: 'new row violates check constraint "acc_attachments_byte_size_check"' }).code, 'FILE_TOO_LARGE');
  assert.equal(mapDbError({ message: 'connection refused' }), null, 'anything else is not given a friendly meaning');
  assert.deepEqual([formatBytes(512), formatBytes(2048), formatBytes(MAX_BYTES)], ['512 B', '2.0 KB', '4.00 MB']);
});

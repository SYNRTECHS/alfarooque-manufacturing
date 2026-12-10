'use strict';

/* Rules for document attachments (supabase/acc-schema-v16-statements-attachments.sql). Pure: no database, no request.
   The server never trusts what the browser says about a file: the size is the size of the bytes received, the type
   is checked against the bytes themselves (magic numbers), and the name is rebuilt before it is stored or sent back
   in a header. The database enforces the size and the type allow-list again. */

const crypto = require('crypto');

/* 4 MB per file. A Vercel request body is limited to 4.5 MB; the rest is room for the multipart envelope. */
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = MAX_BYTES + 256 * 1024;
const MAX_NAME = 150;
const MAX_NOTE = 500;

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
/* Extension -> stored content type. Nothing here can run as script in a browser. */
const TYPE_BY_EXTENSION = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  xlsx: XLSX, docx: DOCX, csv: 'text/csv', txt: 'text/plain',
};
const ALLOWED_TYPES = [...new Set(Object.values(TYPE_BY_EXTENSION))];
/* What the bytes must look like for each stored type. */
const KIND_OF_TYPE = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp', [XLSX]: 'xlsx', [DOCX]: 'docx', 'text/csv': 'text', 'text/plain': 'text' };
/* Shown in the page as it is, never run: raster images only. A PDF can carry script, so it is always a download. */
const INLINE_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
/* Types a browser reports when it does not know better; the extension then decides. Windows reports a .csv as an
   Excel sheet when Excel is installed. */
const GENERIC_TYPES = ['', 'application/octet-stream', 'binary/octet-stream', 'application/vnd.ms-excel', 'application/zip', 'application/x-zip-compressed', 'application/csv', 'text/x-csv', 'image/jpg', 'image/pjpeg'];

const ERRORS = {
  NO_FILE: [400, 'Choose a file to attach.'],
  FILE_EMPTY: [400, 'The file is empty.'],
  FILE_TOO_LARGE: [413, 'The file is larger than 4 MB. Attach a smaller file.'],
  FILE_TYPE_NOT_ALLOWED: [415, 'This file type cannot be attached. Allowed: PDF, PNG, JPEG, WEBP, XLSX, DOCX, CSV and plain text.'],
  FILE_TYPE_MISMATCH: [415, 'The file content does not match its type. It was not attached.'],
  INVALID_FILE_NAME: [400, 'The file name is not usable. Rename the file and try again.'],
  INVALID_FILE: [400, 'The file could not be read.'],
  NOTE_TOO_LONG: [400, 'The note is too long (500 characters at most).'],
  INVALID_ATTACHMENT_TARGET: [400, 'Unknown document.'],
  NOT_FOUND: [404, 'Not found.'],
};

class AttachmentError extends Error {
  constructor(code, message, status) {
    const hit = ERRORS[code];
    super(message || (hit && hit[1]) || 'The attachment request could not be completed.');
    this.code = code; this.status = status || (hit && hit[0]) || 400;
  }
}

/* ACC:CODE raised by the database -> the same error the validation here would give. Null when it is something else. */
function mapDbError(error) {
  const code = (/ACC:([A-Z_]+)/.exec(String(error && error.message)) || [])[1];
  if (code && ERRORS[code]) return new AttachmentError(code);
  /* The table's own checks, reached only if the function-level checks were bypassed. */
  const text = String((error && error.message) || '');
  if (/acc_attachments_byte_size_check/.test(text)) return new AttachmentError('FILE_TOO_LARGE');
  if (/acc_attachments_content_type_check/.test(text)) return new AttachmentError('FILE_TYPE_NOT_ALLOWED');
  return null;
}

/* A name that is safe to store, to show and to put in a header: no path, no control or bidi-override characters (a
   right-to-left override can make "exe.pdf" read as "fdp.exe"), no characters Windows refuses, at most 150 characters
   with the extension kept. Arabic and other letters are kept. Returns '' when nothing usable is left. */
function sanitizeFileName(input) {
  let name = String(input == null ? '' : input).normalize('NFC');
  name = name.split(/[\\/]/).pop();
  name = name.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '');
  name = name.replace(/[<>:"|?*]/g, '_').replace(/\s+/g, ' ').trim();
  name = name.replace(/^[. ]+/, '').replace(/[. ]+$/, '');
  if (!name) return '';
  const chars = Array.from(name);
  if (chars.length > MAX_NAME) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 12 ? Array.from(name.slice(dot)) : [];
    name = chars.slice(0, MAX_NAME - ext.length).join('').replace(/[. ]+$/, '') + ext.join('');
  }
  return name;
}

function extensionOf(name) {
  const dot = String(name).lastIndexOf('.');
  return dot > 0 ? String(name).slice(dot + 1).toLowerCase() : '';
}

function startsWith(buffer, bytes, offset = 0) {
  if (buffer.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buffer[offset + i] !== bytes[i]) return false;
  return true;
}

/* Text: valid UTF-8 (or UTF-16 with a byte-order mark) with no NUL and no control characters besides tab and line ends. */
function looksLikeText(buffer) {
  if (startsWith(buffer, [0xff, 0xfe]) || startsWith(buffer, [0xfe, 0xff])) return buffer.length % 2 === 0;
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch (_) { return false; }
  return !/[\u0000-\u0008\u000b\u000e-\u001f]/.test(text);
}

/* What the bytes are: 'pdf' | 'png' | 'jpeg' | 'webp' | 'xlsx' | 'docx' | 'zip' | 'text' | null (unknown binary). */
function sniffKind(buffer) {
  if (!buffer || !buffer.length) return null;
  if (startsWith(buffer, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'pdf';                                   // %PDF-
  if (startsWith(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (startsWith(buffer, [0xff, 0xd8, 0xff])) return 'jpeg';
  if (startsWith(buffer, [0x52, 0x49, 0x46, 0x46]) && startsWith(buffer, [0x57, 0x45, 0x42, 0x50], 8)) return 'webp'; // RIFF....WEBP
  if (startsWith(buffer, [0x50, 0x4b, 0x03, 0x04])) {                                                     // ZIP container
    /* Office files are ZIP archives; entry names are stored as plain bytes in the archive's directory. */
    if (!buffer.includes('[Content_Types].xml')) return 'zip';
    if (buffer.includes('xl/workbook.xml')) return 'xlsx';
    if (buffer.includes('word/document.xml')) return 'docx';
    return 'zip';
  }
  return looksLikeText(buffer) ? 'text' : null;
}

/* The type a file claims: what the browser sent when it is one we store, otherwise what the extension says. */
function claimedType(fileName, browserType) {
  const sent = String(browserType || '').split(';')[0].trim().toLowerCase();
  const byExtension = TYPE_BY_EXTENSION[extensionOf(fileName)] || null;
  if (ALLOWED_TYPES.includes(sent)) return { type: sent, byExtension };
  if (GENERIC_TYPES.includes(sent)) return { type: byExtension, byExtension };
  return { type: null, byExtension };
}

/* Validates one upload. Returns { file_name, content_type, byte_size, sha256 } or throws AttachmentError. */
function checkUpload({ name, type, buffer }) {
  if (!buffer || typeof buffer.length !== 'number') throw new AttachmentError('NO_FILE');
  if (buffer.length === 0) throw new AttachmentError('FILE_EMPTY');
  if (buffer.length > MAX_BYTES) throw new AttachmentError('FILE_TOO_LARGE');
  const fileName = sanitizeFileName(name);
  if (!fileName) throw new AttachmentError('INVALID_FILE_NAME');
  const claimed = claimedType(fileName, type);
  /* The extension and the declared type must name the same allowed type: "report.pdf" sent as image/png is refused. */
  if (!claimed.type || !claimed.byExtension) throw new AttachmentError('FILE_TYPE_NOT_ALLOWED');
  if (claimed.type !== claimed.byExtension) throw new AttachmentError('FILE_TYPE_MISMATCH');
  if (sniffKind(buffer) !== KIND_OF_TYPE[claimed.type]) throw new AttachmentError('FILE_TYPE_MISMATCH');
  return { file_name: fileName, content_type: claimed.type, byte_size: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex') };
}

function cleanNote(value) {
  const note = String(value == null ? '' : value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
  if (Array.from(note).length > MAX_NOTE) throw new AttachmentError('NOTE_TOO_LONG');
  return note || null;
}

/* Content-Disposition with an ASCII fallback and the real (UTF-8) name, RFC 6266 / RFC 5987. */
function contentDisposition(fileName, inline) {
  const safe = sanitizeFileName(fileName) || 'file';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\%;]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${inline ? 'inline' : 'attachment'}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/* Headers for serving a stored file. Inline only when asked for and only for raster images; everything else, and
   everything by default, is a download. nosniff stops a browser from treating the bytes as another type, and the
   sandboxed policy means that even an opened file runs nothing and loads nothing in this site's origin. */
function downloadHeaders(meta, wantInline) {
  const type = ALLOWED_TYPES.includes(meta.content_type) ? meta.content_type : 'application/octet-stream';
  const inline = !!wantInline && INLINE_TYPES.includes(type);
  return {
    'Content-Type': type.startsWith('text/') ? `${type}; charset=utf-8` : type,
    'Content-Disposition': contentDisposition(meta.file_name, inline),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'private, no-store',
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SCOPE_KINDS = ['invoice', 'bill', 'sales_invoice', 'purchase_invoice'];

/* The document an attachment belongs to, from the route: a native id is a UUID, a SmartLife id is its external id. */
function scopeOf(kind, id) {
  const value = String(id == null ? '' : id).trim();
  if (!SCOPE_KINDS.includes(kind)) throw new AttachmentError('INVALID_ATTACHMENT_TARGET');
  if (kind === 'invoice' || kind === 'bill') { if (!UUID.test(value)) throw new AttachmentError('NOT_FOUND'); } else if (!/^[\w.\-]{1,80}$/.test(value)) throw new AttachmentError('NOT_FOUND');
  return { kind, id: value };
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

module.exports = {
  MAX_BYTES, MAX_REQUEST_BYTES, MAX_NAME, MAX_NOTE, TYPE_BY_EXTENSION, ALLOWED_TYPES, INLINE_TYPES, ERRORS, UUID,
  AttachmentError, mapDbError, sanitizeFileName, extensionOf, sniffKind, claimedType, checkUpload, cleanNote,
  contentDisposition, downloadHeaders, scopeOf, formatBytes,
};

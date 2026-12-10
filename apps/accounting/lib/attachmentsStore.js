'use strict';

/* Database side of document attachments (supabase/acc-schema-v16-statements-attachments.sql). Server-only: takes the
   service-role client. The rules live in lib/attachments.js; the database repeats the limits and writes the audit row
   in the same transaction as the file. */

const { AttachmentError, mapDbError } = require('./attachments');

const LIST_COLUMNS = 'id,file_name,content_type,byte_size,sha256,note,uploaded_by,created_at';

function fromDb(error, fallback) {
  const mapped = mapDbError(error);
  if (mapped) return mapped;
  console.error('[accounting/attachments]', error && error.message);
  return new AttachmentError('FAILED', fallback || 'The attachment request could not be completed. Nothing was changed.', 500);
}

function scoped(query, scope) {
  if (scope.kind === 'invoice') return query.eq('invoice_id', scope.id);
  if (scope.kind === 'bill') return query.eq('bill_id', scope.id);
  return query.eq('record_type', scope.kind).eq('external_id', scope.id);
}

/* The document must exist: a list for an unknown document is a 404, not an empty list. */
async function documentExists(sb, scope) {
  const query = scope.kind === 'invoice' ? sb.from('acc_invoices').select('id').eq('id', scope.id)
    : scope.kind === 'bill' ? sb.from('acc_bills').select('id').eq('id', scope.id)
      : sb.from('erp_financial_source_records').select('id').eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife')
        .eq('record_type', scope.kind).eq('external_id', scope.id);
  const { data, error } = await query.maybeSingle();
  if (error) throw fromDb(error, 'Attachments could not be loaded.');
  return !!data;
}

/* Who uploaded each file, as a display name. A missing account reads as unknown rather than failing the list. */
async function uploaderNames(sb, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data, error } = await sb.from('platform_users').select('id,email,full_name').in('id', unique);
  if (error) { console.error('[accounting/attachments] uploader lookup:', error.message); return new Map(); }
  return new Map((data || []).map(u => [u.id, (u.full_name && u.full_name.trim()) || u.email || null]));
}

async function list(sb, scope) {
  if (!(await documentExists(sb, scope))) throw new AttachmentError('NOT_FOUND');
  const { data, error } = await scoped(sb.from('acc_attachments').select(LIST_COLUMNS), scope).is('deleted_at', null)
    .order('created_at', { ascending: false }).limit(500);
  if (error) throw fromDb(error, 'Attachments could not be loaded.');
  const names = await uploaderNames(sb, (data || []).map(r => r.uploaded_by));
  return (data || []).map(({ uploaded_by, ...row }) => ({ ...row, uploaded_by_name: names.get(uploaded_by) || null }));
}

/* `file` is the result of checkUpload(); `buffer` the bytes it was computed from. */
async function add(sb, scope, file, buffer, note, actor) {
  const { data, error } = await sb.rpc('acc_attachment_add', {
    p_scope: scope, p_file_name: file.file_name, p_content_type: file.content_type,
    p_content_base64: Buffer.from(buffer).toString('base64'), p_note: note, p_actor: actor || null,
  });
  if (error) throw fromDb(error, 'The file could not be saved. Nothing was attached.');
  /* The database hashes what it stored; a different hash would mean the bytes changed on the way. */
  if (!data || !data.attachment || data.attachment.sha256 !== file.sha256) {
    console.error('[accounting/attachments] stored hash differs from the uploaded file');
    throw new AttachmentError('FAILED', 'The file could not be verified after saving. Remove it and upload it again.', 500);
  }
  const names = await uploaderNames(sb, [data.attachment.uploaded_by]);
  const { id, file_name, content_type, byte_size, sha256, note: savedNote, created_at, uploaded_by } = data.attachment;
  return { attachment: { id, file_name, content_type, byte_size, sha256, note: savedNote, created_at, uploaded_by_name: names.get(uploaded_by) || null }, duplicate: !!data.duplicate };
}

async function remove(sb, scope, id, actor) {
  const { data, error } = await sb.rpc('acc_attachment_delete', { p_scope: scope, p_id: id, p_actor: actor || null });
  if (error) throw fromDb(error, 'The attachment could not be removed.');
  return { id, replayed: !!(data && data.replayed) };
}

/* The stored file: metadata and a Buffer of its bytes. */
async function content(sb, scope, id) {
  const { data, error } = await sb.rpc('acc_attachment_content', { p_scope: scope, p_id: id });
  if (error) throw fromDb(error, 'The file could not be read.');
  if (!data || !data.content_base64) throw new AttachmentError('NOT_FOUND');
  const buffer = Buffer.from(data.content_base64, 'base64');
  if (buffer.length !== Number(data.byte_size)) {
    console.error('[accounting/attachments] stored size differs from the bytes read');
    throw new AttachmentError('FAILED', 'The file could not be read.', 500);
  }
  return { meta: { id: data.id, file_name: data.file_name, content_type: data.content_type, byte_size: data.byte_size, sha256: data.sha256 }, buffer };
}

module.exports = { list, add, remove, content, documentExists };

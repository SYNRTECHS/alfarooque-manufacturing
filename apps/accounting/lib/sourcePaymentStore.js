'use strict';

/* Database side of the SmartLife payment-history import (supabase/acc-schema-v13-source-payment-history.sql).
   Server-only: takes the service-role client. The rules live in lib/sourcePayments.js; this module reads and writes. */

const { readExport, validateExport, linkPaymentHistory, sha256, mapDbError } = require('./sourcePayments');

const PAGE = 1000;
const STAGE_CHUNK = 400;
const LINK_CHUNK = 1500;
const TABLE = { payments: 'acc_source_payments', vouchers: 'acc_source_vouchers' };

async function readAll(sb, table, columns, apply) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    let query = sb.from(table).select(columns).order('id', { ascending: true }).range(from, from + PAGE - 1);
    if (apply) query = apply(query);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    out.push(...data);
    if (data.length < PAGE) return out;
  }
}

class ImportError extends Error {
  constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra || {}; }
}
function fromDb(error) {
  const mapped = mapDbError(error);
  if (mapped) return new ImportError(mapped.status, mapped.code, mapped.error);
  console.error('[accounting/source-payments]', error && error.message);
  return new ImportError(500, 'IMPORT_FAILED', 'The import could not be saved. Nothing was changed by this step; try again.');
}

const FILE_ERRORS = {
  EMPTY_FILE: 'The file is empty.',
  INVALID_JSON: 'The file is not valid JSON.',
  NO_ROWS_ARRAY: 'The file has no "rows" list.',
  NO_ROWS: 'The file has no rows.',
  UNKNOWN_COLUMNS: 'These columns are not a SmartLife payments or voucher export.',
  MISSING_COLUMNS: 'Required columns are missing.',
  VOUCHER_KIND_REQUIRED: 'Choose whether these are receipt vouchers (money in) or payment vouchers (money out).',
};

/* Reads and validates a file; nothing is stored. */
function inspect({ content, file_name, voucher_kind }) {
  const read = readExport(content, file_name);
  if (read.error) throw new ImportError(400, read.error, FILE_ERRORS[read.error] || 'The file could not be read.', { columns: read.columns, missing: read.missing, expected: read.expected });
  const voucherKind = read.kind === 'vouchers' ? (voucher_kind === 'receipt' || voucher_kind === 'payment' ? voucher_kind : read.voucherKind) : null;
  if (read.kind === 'vouchers' && !voucherKind) throw new ImportError(400, 'VOUCHER_KIND_REQUIRED', FILE_ERRORS.VOUCHER_KIND_REQUIRED, { kind: 'vouchers' });
  const checked = validateExport(read.rows, read.kind, voucherKind);
  return { kind: read.kind, voucherKind, declared: read.declared, file_sha256: sha256(String(content)), rows_in_file: read.rows.length, ...checked };
}

/* What importing this file would do, against what is already stored. */
async function preview(sb, input) {
  const file = inspect(input);
  const stored = new Map((await readAll(sb, TABLE[file.kind], 'id,external_id,row_hash')).map(r => [r.external_id, r.row_hash]));
  let fresh = 0, changed = 0, unchanged = 0; const changedIds = [];
  for (const row of file.valid) {
    const hash = stored.get(row.external_id);
    if (hash === undefined) fresh++; else if (hash === row.row_hash) unchanged++; else { changed++; if (changedIds.length < 50) changedIds.push(row.external_id); }
  }
  const { data: running, error } = await sb.from('acc_source_import_batches').select('id,processed_rows,total_rows,started_at')
    .eq('kind', file.kind).eq('file_sha256', file.file_sha256).eq('status', 'running').maybeSingle();
  if (error) throw fromDb(error);
  const declaredRows = file.declared.row_count, declaredSum = file.declared.amount_sum;
  return {
    kind: file.kind, voucher_kind: file.voucherKind, file_sha256: file.file_sha256, rows_in_file: file.rows_in_file,
    valid: file.valid.length, rejected: file.rejected.length, rejected_rows: file.rejected.slice(0, 100), warnings: file.warnings.slice(0, 100),
    amount_sum: file.amount_sum, declared: file.declared,
    declared_check: declaredRows === null || declaredRows === undefined ? null : {
      rows_match: declaredRows === file.rows_in_file,
      amount_match: declaredSum === null ? null : declaredSum === file.amount_sum,
    },
    new: fresh, changed, unchanged, changed_ids: changedIds, already_stored: stored.size,
    resume: running ? { batch_id: running.id, processed_rows: running.processed_rows, total_rows: running.total_rows, started_at: running.started_at } : null,
    sample: file.valid.slice(0, 5).map(({ raw, ...row }) => row),
  };
}

/* Validates again on the server, opens (or resumes) the batch and stages every valid row. */
async function start(sb, input, actor) {
  const file = inspect(input);
  if (!file.valid.length) throw new ImportError(400, 'EMPTY_IMPORT', 'No valid rows to import.');
  const { data: opened, error } = await sb.rpc('acc_source_import_start', {
    p_kind: file.kind, p_file_name: String(input.file_name || '').slice(0, 200), p_sha256: file.file_sha256,
    p_total_rows: file.valid.length, p_source_total: file.amount_sum, p_actor: actor,
  });
  if (error) throw fromDb(error);
  const { count, error: countError } = await sb.from('acc_source_import_rows').select('row_index', { count: 'exact', head: true }).eq('batch_id', opened.batch_id);
  if (countError) throw fromDb(countError);
  if (count !== file.valid.length) {
    const staged = file.valid.map((row, seq) => ({ batch_id: opened.batch_id, row_index: seq, payload: { ...row, row_index: seq, file_row: row.row_index } }));
    for (let i = 0; i < staged.length; i += STAGE_CHUNK) {
      const { error: stageError } = await sb.from('acc_source_import_rows').upsert(staged.slice(i, i + STAGE_CHUNK), { onConflict: 'batch_id,row_index' });
      if (stageError) throw fromDb(stageError);
    }
  }
  return { ...opened, kind: file.kind, rejected: file.rejected.length };
}

async function step(sb, batchId, actor, limit) {
  const { data, error } = await sb.rpc('acc_source_import_step', { p_batch: batchId, p_limit: limit || 200, p_actor: actor });
  if (error) throw fromDb(error);
  return data;
}

/* Re-derives every link from the stored rows and the imported documents, then stores what changed. */
async function relink(sb, actor) {
  const [payments, vouchers, documents] = await Promise.all([
    readAll(sb, 'acc_source_payments', 'id,external_id,payment_kind,direction,doc_type,document_reference,payment_date,amount,voucher_number'),
    readAll(sb, 'acc_source_vouchers', 'id,external_id,voucher_kind,voucher_number,reference,voucher_date,amount,operation_type'),
    readAll(sb, 'erp_financial_source_records', 'id,record_type,external_id,source_reference,total_amount,paid_amount,source_status',
      q => q.eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').in('record_type', ['sales_invoice', 'purchase_invoice'])),
  ]);
  const links = linkPaymentHistory({ payments, vouchers, documents });
  const all = [...links.payments, ...links.vouchers];
  let paymentsChanged = 0, vouchersChanged = 0;
  for (let i = 0; i < all.length; i += LINK_CHUNK) {
    const { data, error } = await sb.rpc('acc_source_apply_links', { p_links: all.slice(i, i + LINK_CHUNK), p_actor: actor });
    if (error) throw fromDb(error);
    paymentsChanged += data.payments_changed; vouchersChanged += data.vouchers_changed;
  }
  return { payments: payments.length, vouchers: vouchers.length, documents: documents.length, payments_changed: paymentsChanged, vouchers_changed: vouchersChanged };
}

async function reconciliation(sb) {
  const { data, error } = await sb.rpc('acc_source_payment_reconciliation', {});
  if (error) throw fromDb(error);
  return data;
}

async function finish(sb, batchId, actor) {
  const { data: closed, error } = await sb.rpc('acc_source_import_finish', { p_batch: batchId, p_status: 'completed', p_summary: null, p_actor: actor });
  if (error) throw fromDb(error);
  const linked = await relink(sb, actor);
  const report = await reconciliation(sb);
  const summary = { linked, documents: report.documents, payments: report.payments, vouchers: report.vouchers, voucher_documents: report.voucher_documents,
    control: report.control, exceptions: report.exceptions.length };
  const { data: saved, error: saveError } = await sb.rpc('acc_source_import_finish', { p_batch: batchId, p_status: 'completed', p_summary: summary, p_actor: actor });
  if (saveError) throw fromDb(saveError);
  return { batch: saved || closed, reconciliation: report };
}

async function overview(sb) {
  const [{ data: batches, error }, report] = await Promise.all([
    sb.from('acc_source_import_batches').select('id,kind,file_name,status,total_rows,processed_rows,inserted_rows,updated_rows,unchanged_rows,source_total,started_at,finished_at,summary')
      .order('id', { ascending: false }).limit(20),
    reconciliation(sb),
  ]);
  if (error) throw fromDb(error);
  return { batches, reconciliation: report };
}

/* Payment history of one imported document, oldest first. */
async function historyOf(sb, docType, externalId) {
  const { data, error } = await sb.from('acc_source_payment_history').select('*').eq('doc_type', docType).eq('document_external_id', String(externalId))
    .order('paid_at', { ascending: true }).limit(500);
  if (error) throw fromDb(error);
  return data;
}

module.exports = { ImportError, inspect, preview, start, step, relink, reconciliation, finish, overview, historyOf, readAll };

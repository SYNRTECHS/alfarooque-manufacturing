'use strict';

/* Imported SmartLife documents that keep working without SmartLife (supabase/acc-schema-v08-source-details-corrections.sql).

   - Line items: SmartLife's list read has no lines, its detail read does. Every detail read is stored
     (erp_source_document_details) and the backlog re-reads a document whenever its list record changed. Reads are
     read-only GETs through the existing central connector; nothing is ever written to SmartLife.
   - Imports: an official export file, or records read through the authorized SmartLife MCP, go through the same
     shared writer as the central sync (apps/shared/financialRecords.js), so the same external id is never stored twice.
   - Corrections: kept in acc_source_corrections beside the source row, never in it. */

const { normalizeSmartErpFinancialRecord, upsertSmartErpFinancialRecords } = require('../../shared/financialRecords');

const RECORD_TYPES = Object.freeze({ 'sales-invoices': 'sales_invoice', purchases: 'purchase_invoice' });
const RESOURCES = Object.freeze({ sales_invoice: 'sales-invoices', purchase_invoice: 'purchases' });
const CORRECTABLE = Object.freeze(['party_name', 'due_date', 'note']);
const FAILURE_LIMIT = 3; // stop a backfill run after this many failed reads in a row (protects the SmartLife account)

async function storeDetail(sb, recordType, externalId, payload, via = 'detail_read') {
  const { data, error } = await sb.rpc('acc_store_source_detail', { p_record_type: recordType, p_external_id: String(externalId), p_payload: payload, p_via: via });
  if (error) throw error;
  return data; // 'stored' | 'unchanged' | 'no_header'
}

async function readDetail(sb, recordType, externalId) {
  const { data, error } = await sb.from('erp_source_document_details')
    .select('detail_payload,line_count,fetched_at,fetched_via,source_missing_at')
    .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType).eq('external_id', String(externalId))
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

/* The list record with the stored lines added. The list record stays the source of the header (it is what the
   central sync refreshes); the stored detail only contributes what the list lacks. */
function mergeDetail(header, detail) {
  if (!header) return null;
  if (!detail || !detail.detail_payload) return header;
  const d = detail.detail_payload;
  const merged = { ...header };
  if (!Array.isArray(header.items) && Array.isArray(d.items)) merged.items = d.items;
  for (const key of ['total_discount', 'total_tax', 'order_discount', 'shipping', 'note', 'staff_note', 'return_sale_ref', 'payments']) {
    if (merged[key] === undefined && d[key] !== undefined) merged[key] = d[key];
  }
  merged._lines_stored_at = detail.fetched_at;
  merged._lines_source = detail.fetched_via;
  return merged;
}

/* One bounded, resumable step of the line-item backfill. `readOne(id)` performs the read-only SmartLife detail read and
   resolves to { record } or { record: null, failed }. Stops early after FAILURE_LIMIT consecutive failures. */
async function backfillDetails(sb, recordType, readOne, limit = 25) {
  const { data: backlog, error } = await sb.rpc('acc_source_detail_backlog', { p_record_type: recordType, p_limit: limit });
  if (error) throw error;
  const result = { attempted: 0, stored: 0, unchanged: 0, from_stored_list: 0, missing_at_source: 0, failed: 0, stopped_early: false };
  /* The central sync's list record already carries the line items for SmartLife sales and purchase invoices. When it
     does, store those lines directly: no SmartLife read, so the backlog clears without clicks and without access. */
  const ids = (backlog || []).map(r => r.external_id);
  const listed = new Map();
  if (ids.length) {
    const { data: headers, error: headerError } = await sb.from('erp_financial_source_records').select('external_id,raw_payload')
      .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType).in('external_id', ids);
    if (headerError) throw headerError;
    for (const h of headers || []) if (h.raw_payload && Array.isArray(h.raw_payload.items) && h.raw_payload.items.length) listed.set(h.external_id, h.raw_payload);
  }
  let failuresInRow = 0;
  for (const row of backlog || []) {
    result.attempted += 1;
    if (listed.has(row.external_id)) {
      const outcome = await storeDetail(sb, recordType, row.external_id, listed.get(row.external_id), 'list_payload');
      if (outcome === 'stored') { result.stored += 1; result.from_stored_list += 1; } else result.unchanged += 1;
      continue;
    }
    const read = await readOne(row.external_id);
    if (read.record) {
      failuresInRow = 0;
      const outcome = await storeDetail(sb, recordType, row.external_id, read.record, 'detail_read');
      if (outcome === 'stored') result.stored += 1; else result.unchanged += 1;
    } else if (read.failed) {
      result.failed += 1;
      failuresInRow += 1;
      if (failuresInRow >= FAILURE_LIMIT) { result.stopped_early = true; break; }
    } else {
      /* SmartLife answered and does not have it: note it, keep everything already stored (never inferred as deleted). */
      result.missing_at_source += 1;
      await sb.from('erp_source_document_details').update({ source_missing_at: new Date().toISOString() })
        .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType).eq('external_id', row.external_id);
    }
  }
  return result;
}

async function coverage(sb) {
  const out = {};
  for (const recordType of Object.keys(RESOURCES)) {
    const [headers, details, backlog] = await Promise.all([
      sb.from('erp_financial_source_records').select('external_id', { count: 'exact', head: true })
        .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType),
      sb.from('erp_source_document_details').select('external_id', { count: 'exact', head: true })
        .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType),
      sb.rpc('acc_source_detail_backlog', { p_record_type: recordType, p_limit: 200 }),
    ]);
    if (headers.error || details.error || backlog.error) throw headers.error || details.error || backlog.error;
    const pending = backlog.data || [];
    out[recordType] = { documents: headers.count || 0, with_lines: details.count || 0,
      missing: pending.filter(r => r.reason === 'missing').length, changed: pending.filter(r => r.reason === 'changed').length,
      backlog_capped: pending.length >= 200 };
  }
  return out;
}

/* Official export or MCP read -> local store, with duplicate detection by the same external id rule as the sync.
   A record whose list row already exists only adds its lines; a new one is written through the shared writer first. */
async function importRecords(sb, recordType, records, via) {
  const resource = RESOURCES[recordType];
  if (!resource) throw Object.assign(new Error('Unknown record type.'), { status: 400 });
  if (!Array.isArray(records) || !records.length || records.length > 500) throw Object.assign(new Error('Send 1 to 500 records.'), { status: 400 });
  const rows = records.map(r => ({ record: r, norm: normalizeSmartErpFinancialRecord(resource, r) }));
  if (rows.some(r => !r.norm)) throw Object.assign(new Error('Every record must be an object.'), { status: 400 });
  const seen = new Set();
  const unique = rows.filter(r => !seen.has(r.norm.external_id) && seen.add(r.norm.external_id));
  const { data: existing, error } = await sb.from('erp_financial_source_records').select('external_id')
    .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType)
    .in('external_id', unique.map(r => r.norm.external_id));
  if (error) throw error;
  const have = new Set((existing || []).map(r => r.external_id));
  const fresh = unique.filter(r => !have.has(r.norm.external_id));
  const header = fresh.length ? await upsertSmartErpFinancialRecords(sb, resource, fresh.map(r => r.record)) : { written: 0, unchanged: 0 };
  const result = { received: records.length, duplicates_in_file: records.length - unique.length, already_imported: have.size,
    headers_written: header.written, lines_stored: 0, lines_unchanged: 0 };
  for (const r of unique) {
    if (!Array.isArray(r.record.items)) continue;
    const outcome = await storeDetail(sb, recordType, r.norm.external_id, r.record, via);
    if (outcome === 'stored') result.lines_stored += 1; else if (outcome === 'unchanged') result.lines_unchanged += 1;
  }
  return result;
}

function sourceValueOf(header, field) {
  if (field === 'party_name') return header.party_name ?? null;
  if (field === 'due_date') return header.due_date ?? null;
  return null;
}

/* Adds (or replaces) a local correction. The source row is untouched; the value SmartLife had is recorded so a later
   source change shows up as a conflict. value === null withdraws the correction. */
async function correct(sb, { recordType, externalId, field, value, reason, userId }) {
  if (!RESOURCES[recordType]) throw Object.assign(new Error('Unknown record type.'), { status: 400 });
  if (!CORRECTABLE.includes(field)) throw Object.assign(new Error('Only the party shown, due date or a note can be corrected locally.'), { status: 400 });
  if (!reason || !String(reason).trim()) throw Object.assign(new Error('A reason is required.'), { status: 400 });
  if (field === 'due_date' && value !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(value))) throw Object.assign(new Error('Due date must be YYYY-MM-DD.'), { status: 400 });
  const { data: header, error } = await sb.from('erp_financial_source_records').select('party_name,due_date')
    .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('record_type', recordType).eq('external_id', String(externalId)).maybeSingle();
  if (error) throw error;
  if (!header) throw Object.assign(new Error('Imported document not found.'), { status: 404 });
  const now = new Date().toISOString();
  const { error: wErr } = await sb.from('acc_source_corrections').update({ status: 'withdrawn', withdrawn_at: now, withdrawn_by: userId || null })
    .eq('tenant_id', 'alfarooque').eq('record_type', recordType).eq('external_id', String(externalId)).eq('field', field).eq('status', 'active');
  if (wErr) throw wErr;
  if (value === null || value === undefined || String(value).trim() === '') return { withdrawn: true };
  const { data, error: iErr } = await sb.from('acc_source_corrections').insert({
    record_type: recordType, external_id: String(externalId), field, local_value: String(value).trim().slice(0, 300),
    source_value: sourceValueOf(header, field), reason: String(reason).trim().slice(0, 500), created_by: userId || null,
  }).select('id,field,local_value,source_value,created_at').single();
  if (iErr) throw iErr;
  return { correction: data };
}

module.exports = { RECORD_TYPES, RESOURCES, CORRECTABLE, storeDetail, readDetail, mergeDetail, backfillDetails, coverage, importRecords, correct };

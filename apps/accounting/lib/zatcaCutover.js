'use strict';

// This gate applies to the real repository. Onboarding samples never enter the sale path.
function cutoverTime(value) {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value || '')) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN;
}
function eligibility(doc, activation, now, row) {
  const start = cutoverTime(activation);
  if (!Number.isFinite(start) || start > now) return 'ACTIVATION_REQUIRED';
  const { inv, input, settings, note, key, kind } = doc;
  if (inv?.source !== 'native' || !inv.id || !inv.invoice_number || settings?.native_invoice_issuing_enabled !== true) return 'NOT_NATIVE';
  const day = new Date(start + 10800000).toISOString().slice(0, 10);
  const times = [inv.created_at, inv.posted_at, input.postedAt];
  if (note) times.push(note.created_at);
  if (times.some(t => !(Date.parse(t) > start && Date.parse(t) <= now)) ||
      [inv.invoice_date, input.invoiceDate].some(d => !d || String(d).slice(0, 10) < day)) return 'PRE_CUTOVER';
  if (row && (row.invoice_id !== inv.id || (row.note_id || null) !== (note?.id || null) ||
      row.document_type !== kind || (row.root_key || row.document_key) !== key ||
      row.document_number !== input.number || !(Date.parse(row.created_at) > start))) return 'DOCUMENT_MISMATCH';
  return null;
}

// Check every sign, correction and send against locally preserved identifiers.
// Never contact SmartLife or accept an unavailable archive as proof of uniqueness.
async function legacyCollision(sb, doc, uuid, hash) {
  const filters = { tenant_id: 'alfarooque', source_system: 'smartlife' };
  const checks = [];
  const archive = () => sb.from('acc_source_zatca_artifacts').select('external_id').match(filters);
  for (const number of new Set([doc.inv.invoice_number, doc.input.number])) {
    if (!number) return true;
    checks.push(archive().eq('reference_no', number).limit(1));
    checks.push(sb.from('erp_financial_source_records').select('external_id').match(filters)
      .eq('record_type', 'sales_invoice').eq('raw_payload->>reference_no', number).limit(1));
  }
  if (uuid) checks.push(archive().eq('zatca_uuid', uuid).limit(1));
  if (hash) checks.push(archive().eq('invoice_hash', hash).limit(1));
  const results = await Promise.all(checks);
  return results.some(r => r.error || !Array.isArray(r.data) || r.data.length);
}
module.exports = { cutoverTime, eligibility, legacyCollision };

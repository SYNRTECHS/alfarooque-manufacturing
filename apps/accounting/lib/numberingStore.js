'use strict';

/* Document numbering: the database calls. Server-only (service-role client). A database message never leaves this
   file. Counters are only ever raised through acc_advance_document_sequence (supabase/acc-schema-v40-numbering.sql). */

const n = require('./numbering');

const { NumberingError } = n;

const REFUSALS = {
  NOT_HIGHER: [409, 'The counter is already at or above that number. A counter can only be raised, so a number is never issued twice.'],
  INVALID_DOC_TYPE: [400, 'Choose a document type.'], INVALID_YEAR: [400, 'Choose a year between 2000 and 2100.'],
  INVALID_NUMBER: [400, 'Enter the last number used, a whole number from 1 to 99,999,999.'], REASON_REQUIRED: [400, 'Give a reason for raising the counter.'],
};

function fromDb(error) {
  const text = String((error && error.message) || '');
  const hit = /ACC:([A-Z_]+)/.exec(text);
  if (hit && REFUSALS[hit[1]]) return new NumberingError(REFUSALS[hit[1]][0], hit[1], REFUSALS[hit[1]][1]);
  if (error && (error.code === '42883' || error.code === 'PGRST202' || /could not find the function/i.test(text))) {
    return new NumberingError(503, 'NUMBERING_NOT_INSTALLED', 'Counter changes are not installed in the database yet (migration v40).');
  }
  if (error && error.code === 'NO_CONFIG') return new NumberingError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/numbering] database error:', text);
  return new NumberingError(500, 'NUMBERING_FAILED', 'The numbering request failed.');
}
const ok = ({ data, error }) => { if (error) throw fromDb(error); return data; };

async function overview(sb, year) {
  const y = Number.isInteger(Number(year)) && Number(year) >= 2000 && Number(year) <= 2100 ? Number(year) : new Date().getUTCFullYear();
  const settings = ok(await sb.from('acc_settings').select('invoice_prefix,bill_prefix,journal_prefix').maybeSingle()) || {};
  const sequences = ok(await sb.from('acc_document_sequences').select('doc_type,seq_year,last_no').order('doc_type').order('seq_year'));
  return { year: y, rows: n.buildOverview({ settings, sequences, year: y }) };
}

async function setPrefixes(sb, body, actor) {
  const patch = n.cleanPrefixes(body);
  const current = ok(await sb.from('acc_settings').select('id,invoice_prefix,bill_prefix,journal_prefix').maybeSingle());
  if (!current) throw new NumberingError(409, 'NO_SETTINGS', 'The company settings are not set up yet.');
  ok(await sb.from('acc_settings').update(patch).eq('id', current.id));
  for (const [col, value] of Object.entries(patch)) {
    if (value === current[col]) continue;
    ok(await sb.from('acc_numbering_audit').insert({ doc_type: col.replace('_prefix', ''), seq_year: new Date().getUTCFullYear(), action: 'prefix', reason: `${current[col] || ''} -> ${value}`, actor: actor || null }));
  }
  return patch;
}

async function advance(sb, body, actor) {
  const v = n.cleanAdvance(body);
  const last = ok(await sb.rpc('acc_advance_document_sequence', { p_type: v.doc_type, p_year: v.year, p_last_no: v.last_no, p_actor: actor || null, p_reason: v.reason }));
  return { doc_type: v.doc_type, year: v.year, last_no: Number(last) };
}

module.exports = { overview, setPrefixes, advance, fromDb };

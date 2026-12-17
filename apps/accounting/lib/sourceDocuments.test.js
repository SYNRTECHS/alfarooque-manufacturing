'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { mergeDetail, backfillDetails, correct, importRecords } = require('./sourceDocuments');

/* Minimal stand-in for the Supabase client: every query chain resolves to the value `answer(table, ops)` returns. */
function fakeDb({ rpc = {}, answer = () => ({ data: null, error: null }) } = {}) {
  const calls = [];
  const chain = (table) => {
    const ops = [];
    const q = new Proxy({}, {
      get(_, prop) {
        if (prop === 'then') return (res, rej) => Promise.resolve(answer(table, ops)).then(res, rej);
        return (...args) => { ops.push([prop, ...args]); return q; };
      },
    });
    calls.push({ table, ops });
    return q;
  };
  return {
    calls,
    from: chain,
    rpc: async (name, args) => { calls.push({ rpc: name, args }); const fn = rpc[name]; return fn ? fn(args) : { data: null, error: null }; },
  };
}

test('mergeDetail adds stored lines without replacing the imported header', () => {
  const header = { id: '540', grand_total: '2761.0000', customer: 'Header name' };
  const merged = mergeDetail(header, { detail_payload: { items: [{ product_id: '1' }], customer: 'Detail name', total_discount: '0.3304' }, fetched_at: 't', fetched_via: 'mcp_read' });
  assert.equal(merged.customer, 'Header name');
  assert.equal(merged.grand_total, '2761.0000');
  assert.equal(merged.items.length, 1);
  assert.equal(merged.total_discount, '0.3304');
  assert.equal(merged._lines_source, 'mcp_read');
  assert.equal(mergeDetail(header, null), header);
});

test('backfill stores reads, marks source-missing without deleting, and stops after repeated failures', async () => {
  const outcomes = { a: { record: { items: [] } }, b: { record: null, failed: false }, c: { record: null, failed: true }, d: { record: null, failed: true }, e: { record: null, failed: true }, f: { record: { items: [] } } };
  const db = fakeDb({ rpc: {
    acc_source_detail_backlog: () => ({ data: Object.keys(outcomes).map(external_id => ({ external_id, reason: 'missing' })), error: null }),
    acc_store_source_detail: () => ({ data: 'stored', error: null }),
  } });
  const result = await backfillDetails(db, 'sales_invoice', async id => outcomes[id], 25);
  assert.deepEqual(result, { attempted: 5, stored: 1, unchanged: 0, from_stored_list: 0, missing_at_source: 1, failed: 3, stopped_early: true });
  const writes = db.calls.filter(c => c.table).flatMap(c => c.ops.map(o => o[0]));
  assert.ok(writes.includes('update'));
  assert.ok(!writes.includes('delete'), 'a missing source row is never deleted');
});

test('backfill stores lines already in the stored list record without reading SmartLife', async () => {
  const stored = [];
  const db = fakeDb({
    rpc: {
      acc_source_detail_backlog: () => ({ data: [{ external_id: '1', reason: 'missing' }, { external_id: '2', reason: 'missing' }], error: null }),
      acc_store_source_detail: args => { stored.push(args); return { data: 'stored', error: null }; },
    },
    answer: table => table === 'erp_financial_source_records'
      ? { data: [{ external_id: '1', raw_payload: { id: '1', items: [{ product_id: '9' }] } }, { external_id: '2', raw_payload: { id: '2' } }], error: null }
      : { data: null, error: null },
  });
  const reads = [];
  const result = await backfillDetails(db, 'sales_invoice', async id => { reads.push(id); return { record: { items: [{ product_id: '8' }] } }; }, 25);
  assert.deepEqual(reads, ['2'], 'only the document without listed lines is read from SmartLife');
  assert.equal(result.from_stored_list, 1);
  assert.equal(result.stored, 2);
  assert.equal(stored.find(s => s.p_external_id === '1').p_via, 'list_payload');
});

test('corrections are limited to descriptive fields, need a reason, and record the source value', async () => {
  const inserted = [];
  const db = fakeDb({ answer: (table, ops) => {
    if (table === 'erp_financial_source_records') return { data: { party_name: 'Source Co', due_date: null }, error: null };
    const insert = ops.find(o => o[0] === 'insert');
    if (insert) { inserted.push(insert[1]); return { data: { id: 1, ...insert[1] }, error: null }; }
    return { data: null, error: null };
  } });
  await assert.rejects(correct(db, { recordType: 'sales_invoice', externalId: '1', field: 'total_amount', value: '1', reason: 'x' }), /Only the party shown/);
  await assert.rejects(correct(db, { recordType: 'sales_invoice', externalId: '1', field: 'party_name', value: 'X', reason: ' ' }), /reason is required/);
  await assert.rejects(correct(db, { recordType: 'sales_invoice', externalId: '1', field: 'due_date', value: '9/1/2026', reason: 'r' }), /YYYY-MM-DD/);
  const saved = await correct(db, { recordType: 'sales_invoice', externalId: '1', field: 'party_name', value: ' Local Co ', reason: 'Trade name', userId: 'u1' });
  assert.equal(saved.correction.local_value, 'Local Co');
  assert.equal(inserted[0].source_value, 'Source Co');
  const withdrawn = await correct(db, { recordType: 'sales_invoice', externalId: '1', field: 'party_name', value: null, reason: 'undo' });
  assert.deepEqual(withdrawn, { withdrawn: true });
});

test('import skips records already stored and duplicates inside the file', async () => {
  const db = fakeDb({
    answer: (table, ops) => (table === 'erp_financial_source_records' && ops.some(o => o[0] === 'in') ? { data: [{ external_id: '540' }], error: null } : { data: [], error: null }),
    rpc: { acc_store_source_detail: () => ({ data: 'unchanged', error: null }) },
  });
  const result = await importRecords(db, 'sales_invoice', [{ id: '540', grand_total: '1', items: [] }, { id: '540', grand_total: '1', items: [] }], 'official_export');
  assert.equal(result.duplicates_in_file, 1);
  assert.equal(result.already_imported, 1);
  assert.equal(result.headers_written, 0);
  assert.equal(result.lines_unchanged, 1);
  await assert.rejects(importRecords(db, 'journal', [{}], 'x'), /Unknown record type/);
  await assert.rejects(importRecords(db, 'sales_invoice', [], 'x'), /1 to 500/);
});

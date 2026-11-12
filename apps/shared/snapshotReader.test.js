'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readSmartErpSnapshot, readAllSmartErpSnapshot, authCooldownRemainingMs } = require('./integrationPlatform');

/* Recording fake of the supabase query builder: honours range()/limit() on the rows it is given
   (which the test supplies already in the order the reader asks for) and records every call. */
function fakeSnapshotDb(tables, errors = {}) {
  const calls = [];
  const from = table => {
    const state = { table, orders: [], eqs: [], range: null, limit: null };
    const builder = {
      select: () => builder,
      eq: (column, value) => { state.eqs.push([column, value]); return builder; },
      order: (column, options) => { state.orders.push([column, options]); return builder; },
      range: (from_, to) => { state.range = [from_, to]; return builder; },
      limit: n => { state.limit = n; return builder; },
      then: (resolve, reject) => {
        calls.push(state);
        if (errors[table]) return Promise.resolve({ data: null, count: null, error: errors[table] }).then(resolve, reject);
        const all = tables[table] || [];
        const rows = state.range ? all.slice(state.range[0], state.range[1] + 1) : all.slice(0, state.limit ?? all.length);
        return Promise.resolve({ data: rows, count: all.length, error: null }).then(resolve, reject);
      },
    };
    return builder;
  };
  return { from, calls };
}

const mapRow = (id, extra = {}) => ({
  source_record_id: String(id), last_synced_at: '2026-11-12T19:00:00Z',
  metadata: { raw_payload: { id, name: `Customer ${id}`, ...extra } },
});

test('snapshot reader orders newest numeric id first, scopes to the entity and returns raw payloads', async () => {
  const db = fakeSnapshotDb({ crm_record_mappings: [mapRow(30), mapRow(20), mapRow(10)] });
  const out = await readSmartErpSnapshot(db, 'customers', { offset: '0', limit: '2' });
  assert.deepEqual(out.records.map(r => r.id), [30, 20]);
  assert.equal(out.total, 3);
  assert.equal(out.limit, 2);
  assert.equal(out.lastSyncedAt, '2026-11-12T19:00:00Z');
  const q = db.calls[0];
  assert.deepEqual(q.orders[0], ['source_record_num', { ascending: false, nullsFirst: false }]);
  assert.ok(q.eqs.some(([c, v]) => c === 'entity_type' && v === 'customers'));
  assert.ok(q.eqs.some(([c, v]) => c === 'source_system' && v === 'smartlife'));
  assert.deepEqual(q.range, [0, 1]);
});

test('snapshot reader pages without overlap and clamps the limit to 500', async () => {
  const db = fakeSnapshotDb({ crm_record_mappings: [mapRow(5), mapRow(4), mapRow(3), mapRow(2), mapRow(1)] });
  const p1 = await readSmartErpSnapshot(db, 'products', { offset: 0, limit: 2 });
  const p2 = await readSmartErpSnapshot(db, 'products', { offset: 2, limit: 2 });
  assert.deepEqual([...p1.records, ...p2.records].map(r => r.id), [5, 4, 3, 2]);
  const big = await readSmartErpSnapshot(db, 'products', { limit: 99999 });
  assert.equal(big.limit, 500);
});

test('snapshot reader search matches inside the payload, then pages the matches', async () => {
  const rows = [mapRow(3, { phone: '0551' }), mapRow(2, { phone: '0999' }), mapRow(1, { phone: '0551' })];
  const out = await readSmartErpSnapshot(fakeSnapshotDb({ crm_record_mappings: rows }), 'customers', { search: '0551', limit: 1, offset: 1 });
  assert.equal(out.total, 2);
  assert.deepEqual(out.records.map(r => r.id), [1]);
});

test('snapshot reader returns an empty result, not an error, for a resource that was never synced', async () => {
  const out = await readSmartErpSnapshot(fakeSnapshotDb({}), 'coupons', {});
  assert.deepEqual([out.records.length, out.total, out.lastSyncedAt], [0, 0, null]);
});

test('snapshot reader tolerates an out-of-range page but surfaces real database errors', async () => {
  const outOfRange = fakeSnapshotDb({}, { crm_record_mappings: { code: 'PGRST103', message: 'Requested range not satisfiable' } });
  assert.equal((await readSmartErpSnapshot(outOfRange, 'customers', { offset: 9999 })).total, 0);
  const broken = fakeSnapshotDb({}, { crm_record_mappings: { code: '42P01', message: 'relation missing' } });
  await assert.rejects(() => readSmartErpSnapshot(broken, 'customers', {}), error => error.code === '42P01');
});

test('snapshot reader falls back to the financial snapshot for invoices only', async () => {
  const financial = [{ raw_payload: { id: 538, total: 10 }, last_synced_at: '2026-11-12T19:01:00Z' }];
  const db = fakeSnapshotDb({ crm_record_mappings: [], erp_financial_source_records: financial });
  const invoices = await readSmartErpSnapshot(db, 'sales-invoices', {});
  assert.deepEqual(invoices.records, [{ id: 538, total: 10 }]);
  assert.ok(db.calls[1].eqs.some(([c, v]) => c === 'record_type' && v === 'sales_invoice'));
  const other = await readSmartErpSnapshot(fakeSnapshotDb({ erp_financial_source_records: financial }), 'customers', {});
  assert.equal(other.records.length, 0);
});

test('readAllSmartErpSnapshot walks every page once and reports completeness', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => mapRow(7 - i));
  const db = fakeSnapshotDb({ crm_record_mappings: rows });
  const all = await readAllSmartErpSnapshot(db, 'products', { pageSize: 3 });
  assert.deepEqual(all.records.map(r => r.id), [7, 6, 5, 4, 3, 2, 1]);
  assert.equal(all.total, 7);
  assert.equal(all.complete, true);
  assert.equal(db.calls.length, 3, 'ceil(7/3) page reads, no extra');
  const capped = await readAllSmartErpSnapshot(fakeSnapshotDb({ crm_record_mappings: rows }), 'products', { pageSize: 3, maxPages: 2 });
  assert.equal(capped.complete, false);
  const empty = await readAllSmartErpSnapshot(fakeSnapshotDb({}), 'coupons');
  assert.deepEqual([empty.records.length, empty.total, empty.complete], [0, 0, true]);
});

test('auth cooldown applies only after a non-successful run that ended in a rejected login', () => {
  const now = Date.parse('2026-11-12T12:00:00Z');
  const MS = 30 * 60 * 1000;
  const run = over => ({ status: 'partial', error_summary: 'products: authentication_failed', completed_at: '2026-11-12T11:50:00Z', ...over });
  assert.equal(authCooldownRemainingMs(run(), MS, now), 20 * 60 * 1000);
  assert.equal(authCooldownRemainingMs(run({ completed_at: '2026-11-12T11:20:00Z' }), MS, now), 0, 'expired after the window');
  assert.equal(authCooldownRemainingMs(run({ status: 'success' }), MS, now), 0);
  assert.equal(authCooldownRemainingMs(run({ error_summary: 'products: connection_error' }), MS, now), 0, 'other failures do not pause syncing');
  assert.equal(authCooldownRemainingMs(run({ completed_at: null }), MS, now), 0, 'a still-running run is the lock job, not the cooldown');
  assert.equal(authCooldownRemainingMs(null, MS, now), 0);
});

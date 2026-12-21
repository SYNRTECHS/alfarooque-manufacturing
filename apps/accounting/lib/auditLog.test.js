'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, merge, SOURCES } = require('./auditLog');

test('every source row becomes the same shape', () => {
  assert.deepEqual(normalize('posting', { at: '2026-12-20T10:00:00Z', actor: 'a@x', enabled: false, switch_name: 'vouchers', reason: 'cutover hold' }),
    { source: 'posting', at: '2026-12-20T10:00:00Z', actor: 'a@x', action: 'disabled vouchers', ref: 'vouchers', detail: 'cutover hold' });
  const p = normalize('permission', { created_at: '2026-12-01T00:00:00Z', actor_email: 'o@x', target_user_id: 'u1', module_id: 'receipts', before_value: { view: true }, after_value: { view: false } });
  assert.equal(p.at, '2026-12-01T00:00:00Z'); assert.equal(p.ref, 'receipts: u1'); assert.match(p.detail, /true.*→.*false/);
  assert.throws(() => normalize('nope', {}), /Unknown audit source/);
  for (const k of Object.keys(SOURCES)) assert.ok(SOURCES[k].table.startsWith('acc_'));
});

test('merge orders newest first across sources and clips long detail', () => {
  const out = merge([{ source: 'setup', rows: [{ at: '2026-01-02T00:00:00Z', action: 'a', detail: 'x'.repeat(2000) }] }, { source: 'ledger', rows: [{ at: '2026-01-03T00:00:00Z', action: 'b' }, { at: '2026-01-01T00:00:00Z', action: 'c' }] }]);
  assert.deepEqual(out.map(r => r.action), ['b', 'a', 'c']);
  assert.ok(out[1].detail.length <= 601);
});

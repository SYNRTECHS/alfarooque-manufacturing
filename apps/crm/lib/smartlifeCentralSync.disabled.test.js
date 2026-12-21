'use strict';

/* Owner instruction 2026-12-21: SmartLife-to-CRM synchronization is switched off for EVERY trigger (login/background,
   schedule, manual Refresh) unless CRM_SMARTLIFE_SYNC=on. These tests keep it off: no write, no SmartLife call. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WRITES = new Set(['insert', 'upsert', 'update', 'delete', 'rpc']);

function fakeClient() {
  const calls = [];
  const row = { id: 'i1', key: 'smartlife', provider: 'smartlife', status: 'connected', last_sync_at: null, config: {} };
  const chain = new Proxy(function () {}, {
    get: (_t, prop) => {
      if (prop === 'then') return resolve => resolve({ data: row, error: null });
      return (...args) => { calls.push(String(prop)); return chain; };
    },
    apply: () => chain,
  });
  return { sb: { from: (...a) => { calls.push('from'); return chain; }, rpc: () => { calls.push('rpc'); return chain; } }, calls };
}

test('every trigger is skipped while CRM_SMARTLIFE_SYNC is not "on"', async () => {
  const saved = process.env.CRM_SMARTLIFE_SYNC;
  delete process.env.CRM_SMARTLIFE_SYNC;
  try {
    const { runCentralSync } = require('./smartlifeCentralSync');
    for (const triggerType of ['manual', 'background', 'scheduled']) {
      const { sb, calls } = fakeClient();
      const res = await runCentralSync(sb, 'smartlife', { triggerType, actor: 'tester' });
      assert.deepEqual([res.status, res.body.skipped, res.body.reason], [200, true, 'smartlife_sync_disabled'], triggerType);
      assert.equal(calls.filter(c => WRITES.has(c)).length, 0, `${triggerType} wrote something`);
    }
  } finally { if (saved !== undefined) process.env.CRM_SMARTLIFE_SYNC = saved; }
});

test('a value other than "on" does not enable it', async () => {
  process.env.CRM_SMARTLIFE_SYNC = 'true';
  try {
    const { runCentralSync } = require('./smartlifeCentralSync');
    const { sb } = fakeClient();
    const res = await runCentralSync(sb, 'smartlife', { triggerType: 'scheduled' });
    assert.equal(res.body.reason, 'smartlife_sync_disabled');
  } finally { delete process.env.CRM_SMARTLIFE_SYNC; }
});

test('the schedule is gone from vercel.json', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8'));
  assert.equal(cfg.schedules, undefined);
  assert.equal(cfg.crons, undefined);
});

#!/usr/bin/env node
'use strict';

/* Two-connection race checks for the ledger core (supabase/acc-schema-v32-ledger-core.sql) on a real PostgreSQL
   (read committed, like production). PGlite has one connection, so these cannot run in the unit suite.

   It needs an ISOLATED PostgreSQL that holds no real data (never the shared Supabase project) and the `pg` module,
   which is not a dependency of this app:
     AF_RACE_PG_MODULE=<path to node_modules/pg>  AF_RACE_PG_PORT=5433  node scripts/verify-v32-races.js
   Defaults: host 127.0.0.1, port 5433, user postgres (trust). The script refuses any other host. It creates a fresh
   database af_v32_race_<time>, builds the same schema as lib/ledgerCore.db.test.js (the voucher kit, then v32), runs
   each race with one transaction holding its locks while the second waits, and drops that database at the end.

   Races: duplicate account number; two reparents that together would make a cycle; deactivating an account against
   adding a child below it (both orders); archiving a cost centre against adding a child (both orders); the same
   posted journal corrected twice; recurring drafts generated twice; two cost-centre imports at once. Each must end
   in exactly one outcome. It also checks that a centre named on a voucher keeps its code and reaches the ledger line. */

const path = require('path');
const assert = require('node:assert/strict');

const HOST = process.env.AF_RACE_PG_HOST || '127.0.0.1';
const PORT = Number(process.env.AF_RACE_PG_PORT || 5433);
if (!['127.0.0.1', 'localhost', '::1'].includes(HOST)) { console.error('Refusing: the race checks run only against a local, isolated PostgreSQL.'); process.exit(2); }
const { Client } = require(process.env.AF_RACE_PG_MODULE || 'pg');
const DB = `af_v32_race_${Date.now()}`;
const conn = database => ({ host: HOST, port: PORT, user: process.env.AF_RACE_PG_USER || 'postgres', database });

/* A stand-in for PGlite over one pg connection to the scratch database, so the PGlite test kits build the schema. */
class PgAsPglite {
  constructor() { this.client = new Client(conn(DB)); this.ready = this.client.connect(); }
  async exec(sql) { await this.ready; return this.client.query(sql); }
  async query(sql, params) { await this.ready; return this.client.query(sql, params); }
}
const pgliteId = require.resolve('@electric-sql/pglite', { paths: [path.join(__dirname, '..')] });
require.cache[pgliteId] = { id: pgliteId, filename: pgliteId, loaded: true, exports: { PGlite: PgAsPglite } };

const { read, ACTOR } = require('../lib/nativeDbTestkit');
const { vouchersDb, save, post } = require('../lib/vouchersTestkit');

const callOn = async (client, fn, ...args) => {
  const sql = `select ${fn}(${args.map((a, i) => `$${i + 1}${a !== null && typeof a === 'object' ? '::jsonb' : ''}`).join(', ')}) as r`;
  return (await client.query(sql, args.map(a => (a !== null && typeof a === 'object' ? JSON.stringify(a) : a)))).rows[0].r;
};
const code = e => (/ACC:([A-Z_]+)/.exec(String(e && e.message)) || [])[1] || String(e && e.message);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* first: runs inside an open transaction on c1; second: its own transaction on c2, started while c1 still holds its
   locks. Returns both outcomes and whether the second was still waiting when the first committed. */
async function race(c1, c2, first, second) {
  await c1.query('begin');
  let r1;
  try { r1 = { ok: await first(c1) }; } catch (e) { await c1.query('rollback'); throw e; }
  let settled = false;
  const p2 = (async () => {
    await c2.query('begin');
    try { const ok = await second(c2); await c2.query('commit'); return { ok }; }
    catch (e) { await c2.query('rollback'); return { err: code(e) }; }
    finally { settled = true; }
  })();
  await sleep(400);
  const waited = !settled;
  await c1.query('commit');
  return { r1, r2: await p2, waited };
}

async function main() {
  const admin = new Client(conn('postgres'));
  await admin.connect();
  await admin.query(`create database ${DB}`);
  const results = [];
  const check = (name, cond, detail) => { results.push([name, !!cond, detail]); console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };
  let db; let c2;
  try {
    db = await vouchersDb();
    await db.exec(`
      alter table erp_smartlife_journal_entries add column if not exists entry_datetime timestamptz, add column if not exists branch_id text,
        add column if not exists branch_name text, add column if not exists raw_payload jsonb not null default '{}'::jsonb;
      alter table erp_smartlife_journal_lines add column if not exists branch_id text;
      create table if not exists crm_record_mappings (id uuid primary key default gen_random_uuid(), tenant_id text, entity_type text, source_system text,
        source_record_id text, metadata jsonb, updated_at timestamptz default now());`);
    /* as in production since 2026-12-20: v21 and v34 (posting at four decimals) under v32 */
    await db.exec(read('acc-schema-v21-setup-suggestions.sql'));
    await db.exec(read('acc-schema-v34-ledger-storage-scale.sql'));
    await db.exec(read('acc-schema-v32-ledger-core.sql'));
    const c1 = db.client;
    c2 = new Client(conn(DB)); await c2.connect();
    const acc = async c => (await c1.query('select id from acc_chart_of_accounts where account_code = $1', [c])).rows[0].id;
    const save1 = (c, payload) => callOn(c, 'acc_ledger_save_account', payload, ACTOR);

    /* 1. duplicate account number */
    let r = await race(c1, c2, c => save1(c, { account_code: 'RACE1', name: 'First' }), c => save1(c, { account_code: 'RACE1', name: 'Second' }));
    const dup = Number((await c1.query("select count(*) n from acc_chart_of_accounts where account_code = 'RACE1'")).rows[0].n);
    check('duplicate account number: one account, the second refused', dup === 1 && r.r2.err === 'ACCOUNT_CODE_EXISTS' && r.waited, `${r.r2.err}, waited ${r.waited}`);

    /* 2. two reparents that together make a cycle */
    const p = (await save1(c1, { account_code: 'RP', name: 'P' })).account; const q = (await save1(c1, { account_code: 'RQ', name: 'Q' })).account;
    r = await race(c1, c2, c => save1(c, { id: p.id, parent_id: q.id }), c => save1(c, { id: q.id, parent_id: p.id }));
    const qParent = (await c1.query('select parent_id from acc_chart_of_accounts where id = $1', [q.id])).rows[0].parent_id;
    check('concurrent reparent: no cycle, the second refused', r.r2.err === 'PARENT_CYCLE' && qParent === null && r.waited, r.r2.err);

    /* 3. deactivate a parent against adding a child below it, both orders */
    const h = (await save1(c1, { account_code: 'RH', name: 'Heading' })).account;
    r = await race(c1, c2, c => callOn(c, 'acc_ledger_set_account_active', h.id, false, 'closing it now', ACTOR), c => save1(c, { account_code: 'RH1', name: 'Child', parent_id: h.id }));
    check('deactivate, then child: child refused', r.r2.err === 'PARENT_INACTIVE' && r.waited, r.r2.err);
    const h2 = (await save1(c1, { account_code: 'RH2', name: 'Heading 2' })).account;
    r = await race(c1, c2, c => save1(c, { account_code: 'RH21', name: 'Child', parent_id: h2.id }), c => callOn(c, 'acc_ledger_set_account_active', h2.id, false, 'closing it now', ACTOR));
    check('child, then deactivate: deactivation refused', r.r2.err === 'HAS_ACTIVE_CHILDREN' && r.waited, r.r2.err);

    /* 4. archive a cost centre against adding a child, both orders */
    const x = (await callOn(c1, 'acc_cost_center_save', { code: 'RX', name: 'Centre' }, ACTOR)).cost_center;
    r = await race(c1, c2, c => callOn(c, 'acc_cost_center_archive', x.id, true, 'closing it now', ACTOR), c => callOn(c, 'acc_cost_center_save', { code: 'RX1', name: 'Child', parent_id: x.id }, ACTOR));
    check('archive, then child centre: child refused', r.r2.err === 'PARENT_INACTIVE' && r.waited, r.r2.err);
    const y = (await callOn(c1, 'acc_cost_center_save', { code: 'RY', name: 'Centre 2' }, ACTOR)).cost_center;
    r = await race(c1, c2, c => callOn(c, 'acc_cost_center_save', { code: 'RY1', name: 'Child', parent_id: y.id }, ACTOR), c => callOn(c, 'acc_cost_center_archive', y.id, true, 'closing it now', ACTOR));
    check('child centre, then archive: archive refused', r.r2.err === 'HAS_ACTIVE_CHILDREN' && r.waited, r.r2.err);

    /* 5. the same posted journal corrected twice */
    const lines = [{ account_id: await acc('E1'), debit: 20, credit: 0 }, { account_id: await acc('T7'), debit: 0, credit: 20 }];
    const posted = await post(db, await save(db, { kind: 'journal', voucher_date: '2026-12-05', lines }), true);
    const v = posted.voucher;
    r = await race(c1, c2, c => callOn(c, 'acc_ledger_correct_journal', v.id, 'wrong amount', v.version, '2026-12-10', 'one', ACTOR),
                           c => callOn(c, 'acc_ledger_correct_journal', v.id, 'wrong amount', v.version, '2026-12-10', 'two', ACTOR));
    const rev = Number((await c1.query("select count(*) n from acc_journal_entries where reverses_entry_id = $1", [v.journal_entry_id])).rows[0].n);
    const drafts = Number((await c1.query("select count(*) n from acc_vouchers where idempotency_key like $1", [`copy:correct:${v.id}:%`])).rows[0].n);
    check('correction twice: one reversal, one corrected draft', rev === 1 && drafts === 1 && ['NOT_REVERSIBLE', 'STALE_VERSION'].includes(r.r2.err) && r.waited, `${r.r2.err}, reversals ${rev}, drafts ${drafts}`);

    /* 6. recurring drafts generated twice */
    const t = (await callOn(c1, 'acc_recurring_save', { name: 'Rent', frequency: 'monthly', start_date: '2026-10-31', lines }, ACTOR)).template;
    r = await race(c1, c2, c => callOn(c, 'acc_recurring_generate', t.id, '2026-12-31', ACTOR), c => callOn(c, 'acc_recurring_generate', t.id, '2026-12-31', ACTOR));
    const made = Number((await c1.query("select count(*) n from acc_vouchers where idempotency_key like $1", [`recurring:${t.id}:%`])).rows[0].n);
    check('recurring generate twice: one draft set', made === 3 && r.r1.ok.generated.length === 3 && r.r2.ok && r.r2.ok.generated.length === 0 && r.waited, `drafts ${made}`);

    /* 7. two cost-centre imports at once: one master, parents derived once, no duplicate */
    for (const [sid, number] of [['1', '50'], ['2', '5001'], ['3', '5002']]) {
      await c1.query("insert into crm_record_mappings (tenant_id, entity_type, source_system, source_record_id, metadata) values ('alfarooque', 'cost-centers', 'smartlife', $1, $2)",
        [sid, JSON.stringify({ raw_payload: { id: sid, number, name: `Centre ${number}` } })]);
    }
    r = await race(c1, c2, c => callOn(c, 'acc_import_cost_centers_from_source', ACTOR), c => callOn(c, 'acc_import_cost_centers_from_source', ACTOR));
    const centres = Number((await c1.query("select count(*) n from acc_cost_centers where code in ('50', '5001', '5002')")).rows[0].n);
    const under = Number((await c1.query("select count(*) n from acc_cost_centers c join acc_cost_centers p on p.id = c.parent_id where p.code = '50'")).rows[0].n);
    check('import twice: one master, parents once', centres === 3 && under === 2 && r.r2.ok && r.r2.ok.created === 0 && r.waited, `centres ${centres}, below 50: ${under}`);

    /* 8. a voucher posted while its cost centre is being renamed: the rename waits for nothing it may break */
    const dc = (await callOn(c1, 'acc_cost_center_save', { code: 'RD', name: 'Dept' }, ACTOR)).cost_center;
    const draft = await save(db, { kind: 'journal', voucher_date: '2026-12-05', lines: [{ ...lines[0], cost_center_id: dc.id }, lines[1]] });
    const rename = await callOn(c1, 'acc_cost_center_save', { id: dc.id, code: 'RD2' }, ACTOR).then(() => 'renamed', e => code(e));
    check('a centre named on a voucher line keeps its code', rename === 'COST_CENTER_CODE_LOCKED', rename);
    const p8 = await post(db, draft, true);
    const lineCc = (await c1.query('select count(*) n from acc_journal_lines where entry_id = $1 and cost_center_id = $2', [p8.voucher.journal_entry_id, dc.id])).rows[0].n;
    check('posting writes the centre onto the ledger line', Number(lineCc) === 1, `lines ${lineCc}`);
  } finally {
    if (c2) await c2.end().catch(() => {});
    if (db) await db.client.end().catch(() => {});
    await admin.query(`drop database if exists ${DB} with (force)`).catch(() => {});
    await admin.end();
  }
  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} race checks passed.`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error('Race checks could not run:', e.message); process.exit(1); });

'use strict';

/* Opening stock, in an isolated Postgres (PGlite) holding the real Inventory stock schema (v01-v13). The plan keeps
   every figure traceable to the snapshot and refuses to invent one; the load goes through the stock engine, writes
   once and only once, and a dry run writes nothing. All products and figures are made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, invDb, closeAll, pgClient } = require('./invPgTestkit');
const stock = require('./openingStock');

const skip = !PGlite;
test.after(closeAll);

const B = (id, code, name, total, branches) => ({ product_id: id, product_code: code, product_name: name, total_quantity: total, branches });
const WH = { 1: 'مخزن المصنع', 2: 'مخزن 2' };
const br = (q1, q2) => ({ 1: { name: WH[1], quantity: q1 }, 2: { name: WH[2], quantity: q2 } });
const BAL = (id, code, balance, cost) => ({ product_id: id, code, name: `N${code}`, balance, avg_unit_cost: cost, stock_value: Math.round(balance * cost * 100) / 100 });

const branchRows = [
  B(1, 'A', 'Alpha', 10, br(10, 0)),            // 10 x 5.00 = 50.00
  B(2, 'B', 'Beta', 5, br(3, 2)),               // 3 + 2, cost 7.25 -> 21.75 + 14.50
  B(3, 'C', 'Gamma', -4, br(-4, 0)),            // negative: held back
  B(4, 'D', 'Delta', 4, br(4, 0)),              // no cost in the log: held back
  B(5, 'E', 'Echo', 6, br(6, 0)),               // not an inventory product
  B(6, 'F', 'Foxtrot', 3, br(3, 0)),            // the log says 0: loaded, flagged
  B(7, 'G', 'Golf', 0, br(0, 0)),               // nothing on hand: nothing to load
];
const balanceRows = [BAL(1, 'A', 10, 5), BAL(2, 'B', 5, 7.25), BAL(3, 'C', -4, 2), BAL(4, 'D', 4, 0), BAL(5, 'E', 6, 1.5), BAL(6, 'F', 0, 2), BAL(8, 'H', 9, 3)];

async function seed() {
  const db = await invDb();
  const sb = pgClient(db);
  const products = new Map();
  for (const [src, name] of [[1, 'Alpha'], [2, 'Beta'], [3, 'Gamma'], [4, 'Delta'], [6, 'Foxtrot'], [7, 'Golf']]) {
    const id = (await db.query("insert into inv_products (name, source_system, source_record_id) values ($1, 'smartlife', $2) returning id", [name, String(src)])).rows[0].id;
    products.set(String(src), { id, name });
  }
  return { db, sb, products };
}

test('the plan loads what is known, lists what is not, and invents nothing', () => {
  const products = new Map([['1', { id: 'u1' }], ['2', { id: 'u2' }], ['3', { id: 'u3' }], ['4', { id: 'u4' }], ['6', { id: 'u6' }], ['7', { id: 'u7' }]]);
  const plan = stock.buildPlan({ branchRows, balanceRows, products });
  assert.deepEqual(plan.lines.map(l => `${l.code}@${l.warehouse}=${l.qty}x${l.unit_cost}`), ['A@1=10x5', 'B@1=3x7.25', 'B@2=2x7.25', 'F@1=3x2']);
  const kinds = plan.exceptions.map(e => `${e.kind}:${e.code}`).sort();
  assert.deepEqual(kinds, ['balance_only:H', 'log_mismatch:F', 'negative_quantity:C', 'no_cost:D', 'unmapped_product:E']);
  assert.equal(plan.totals.value, 50 + 21.75 + 14.5 + 6);
  assert.equal(plan.totals.per_warehouse['1'].lines, 3); assert.equal(plan.totals.per_warehouse['2'].quantity, 2);
  /* what the log valued (10x5 + 5x7.25 - 4x2 + 0 + 6x1.5 + 0 + 9x3 = 50 + 36.25 - 8 + 9 + 27) but the plan did not load stays visible */
  assert.equal(plan.totals.snapshot_value, 114.25); assert.equal(plan.totals.value_not_loaded, 114.25 - 92.25);
  assert.deepEqual(plan.totals.exceptions, { log_mismatch: 1, negative_quantity: 1, no_cost: 1, unmapped_product: 1, balance_only: 1 });
  const withUncosted = stock.buildPlan({ branchRows, balanceRows, products, includeUncosted: true });
  const d = withUncosted.lines.find(l => l.code === 'D');
  assert.deepEqual([d.unit_cost, d.value, d.uncosted], [0, 0, true], 'an uncosted quantity is valued at zero, never at a guessed price');
  assert.equal(stock.parseJsonl('{"rows":[{"a":1}]}\n\n{"rows":[{"a":2},{"a":3}]}\n').length, 3);
});

test('dry run writes nothing; the load writes stock, movements, average cost and totals once', { skip }, async () => {
  const { db, sb, products } = await seed();
  const plan = stock.buildPlan({ branchRows, balanceRows, products });
  const dry = await stock.applyPlan(sb, plan, { asOf: '2026-12-22' });
  assert.equal(dry.dry_run, true); assert.equal(dry.would_load, 4);
  assert.equal((await db.query('select count(*)::int c from inv_stock')).rows[0].c, 0);
  assert.equal((await db.query('select count(*)::int c from inv_warehouses')).rows[0].c, 0);
  await assert.rejects(stock.applyPlan(sb, plan, { apply: true }), /asOf/);

  const out = await stock.applyPlan(sb, plan, { apply: true, asOf: '2026-12-22', archiveSha: 'abcdef0123456789ffff' });
  assert.deepEqual([out.loaded, out.replayed, out.failed.length], [4, 0, 0]);
  const wh = (await db.query('select code, name from inv_warehouses order by code')).rows;
  assert.deepEqual(wh.map(w => w.code), ['1', '2']); assert.equal(wh[0].name, 'مخزن المصنع');
  const st = (await db.query(`select p.name, w.code, s.qty_on_hand::float q, s.avg_cost::float c from inv_stock s join inv_products p on p.id = s.product_id join inv_warehouses w on w.id = s.warehouse_id order by p.name, w.code`)).rows;
  assert.deepEqual(st, [{ name: 'Alpha', code: '1', q: 10, c: 5 }, { name: 'Beta', code: '1', q: 3, c: 7.25 }, { name: 'Beta', code: '2', q: 2, c: 7.25 }, { name: 'Foxtrot', code: '1', q: 3, c: 2 }]);
  const totals = (await db.query('select name, qty_on_hand::float q from inv_products where qty_on_hand <> 0 order by name')).rows;
  assert.deepEqual(totals, [{ name: 'Alpha', q: 10 }, { name: 'Beta', q: 5 }, { name: 'Foxtrot', q: 3 }], "the product's total is the sum of its warehouses");
  const mv = (await db.query("select movement_type, reference, notes, count(*)::int n from inv_stock_movements group by 1,2,3")).rows;
  assert.deepEqual(mv.map(m => [m.movement_type, m.reference, m.n]), [['adjustment_in', 'OPENING-STOCK-2026-12-22', 4]]);
  assert.match(mv[0].notes, /SmartLife snapshot of 2026-12-22 \(sha256 abcdef0123456789\)/);

  /* running it again with the same capture is a no-op: every adjustment is replayed, no movement is added */
  const again = await stock.applyPlan(sb, plan, { apply: true, asOf: '2026-12-22', archiveSha: 'abcdef0123456789ffff' });
  assert.deepEqual([again.loaded, again.replayed, again.failed.length], [0, 4, 0]);
  assert.equal((await db.query('select count(*)::int c from inv_stock_movements')).rows[0].c, 4);
  assert.equal((await db.query('select sum(qty_on_hand)::float s from inv_stock')).rows[0].s, 18);
  /* a second run with a changed quantity under the same key is refused by the engine, not applied twice */
  const changed = { ...plan, lines: plan.lines.map(l => (l.code === 'A' ? { ...l, qty: 99 } : l)) };
  const refused = await stock.applyPlan(sb, changed, { apply: true, asOf: '2026-12-22', archiveSha: 'abcdef0123456789ffff' });
  assert.equal(refused.failed.length, 1); assert.equal(refused.loaded, 0);
  assert.equal((await db.query("select qty_on_hand::float q from inv_products where name = 'Alpha'")).rows[0].q, 10);
});

test('the ordinary stock documents work on top of the loaded stock', { skip }, async () => {
  const { db, sb, products } = await seed();
  const plan = stock.buildPlan({ branchRows, balanceRows, products });
  await stock.applyPlan(sb, plan, { apply: true, asOf: '2026-12-22' });
  const wh1 = (await db.query("select id from inv_warehouses where code = '1'")).rows[0].id;
  const alpha = products.get('1').id;
  const issue = await sb.rpc('inv_post_goods_issue', { p_payload: { warehouse_id: wh1, items: [{ product_id: alpha, qty_issued: 4 }] }, p_actor: null, p_idempotency_key: 'issue-1' });
  assert.equal(issue.error, null);
  assert.equal((await db.query("select qty_on_hand::float q from inv_products where name = 'Alpha'")).rows[0].q, 6);
  const tooMuch = await sb.rpc('inv_post_goods_issue', { p_payload: { warehouse_id: wh1, items: [{ product_id: alpha, qty_issued: 7 }] }, p_actor: null, p_idempotency_key: 'issue-2' });
  assert.ok(tooMuch.error && /INSUFFICIENT_STOCK/.test(tooMuch.error.message), 'stock cannot go below zero after the opening load');
});

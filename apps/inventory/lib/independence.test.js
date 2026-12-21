'use strict';

/* Independence from SmartLife for the Inventory daily operations. No stock receipt, issue, transfer, adjustment,
   reservation, purchase order or product screen may depend on the SmartLife client: the static import graph of each of
   those routes is followed and must not reach lib/smartlife.js or the shared integration platform. The only routes that talk
   to SmartLife are listed here on purpose. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FORBIDDEN = new Set([path.join(ROOT, 'lib', 'smartlife.js'), path.join(ROOT, '..', 'shared', 'integrationPlatform.js')].map(p => path.normalize(p)));

function resolveFrom(file, spec) {
  let base;
  if (spec.startsWith('@/')) base = path.join(ROOT, spec.slice(2)); else if (spec.startsWith('.')) base = path.resolve(path.dirname(file), spec); else return null;
  for (const c of [base, `${base}.js`, path.join(base, 'index.js')]) if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.normalize(c);
  return null;
}
const requiresOf = file => [...new Set([...fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"]/g)].map(m => resolveFrom(file, m[1] || m[2])).filter(Boolean))];
function reach(entry) {
  const seen = new Map([[path.normalize(entry), null]]); const queue = [path.normalize(entry)];
  while (queue.length) { const f = queue.shift(); for (const r of requiresOf(f)) if (!seen.has(r)) { seen.set(r, f); queue.push(r); } }
  return seen;
}

const ENTRIES = ['goods-receipts/route.js', 'goods-receipts/[id]/route.js', 'goods-issues/route.js', 'transfers/route.js', 'stock/route.js', 'stock-movements/route.js',
  'warehouses/route.js', 'warehouses/[id]/route.js', 'locations/route.js', 'products/route.js', 'products/[id]/route.js', 'materials/route.js', 'reservations/route.js',
  'purchase-orders/route.js', 'purchase-requests/route.js', 'suppliers/route.js', 'categories/route.js', 'units/route.js', 'stats/route.js', 'export/xlsx/route.js'];

test('the entry files exist', () => { for (const e of ENTRIES) assert.ok(fs.existsSync(path.join(ROOT, 'app', 'api', e)), e); });

test('no daily stock route reaches the SmartLife client', () => {
  const problems = [];
  for (const e of ENTRIES) for (const f of reach(path.join(ROOT, 'app', 'api', e)).keys()) if (FORBIDDEN.has(f)) problems.push(`${e} -> ${path.relative(ROOT, f)}`);
  assert.deepEqual(problems, []);
});

test('the only routes that talk to SmartLife are the sync, the live read and the product purchase history', () => {
  const users = [];
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => (d.isDirectory() ? walk(path.join(dir, d.name)) : [path.join(dir, d.name)]));
  for (const f of walk(path.join(ROOT, 'app', 'api'))) if (/route\.js$/.test(f) && requiresOf(f).some(r => FORBIDDEN.has(r))) users.push(path.relative(path.join(ROOT, 'app', 'api'), f).split(path.sep).join('/'));
  assert.deepEqual(users.sort(), ['products/purchase-history/route.js', 'smartlife/[resource]/route.js', 'smartlife/sync/route.js'],
    'a new route that talks to SmartLife must be a deliberate addition here; products/purchase-history is informational and reads SmartLife live (its native replacement is the goods receipt history)');
});

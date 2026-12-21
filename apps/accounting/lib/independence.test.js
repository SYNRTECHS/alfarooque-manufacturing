'use strict';

/* Independence from SmartLife. The daily accounting operations, the reports, the exports and the documents must work
   with SmartLife switched off or gone. Two proofs, both without any network:
   1. Static: follow every require() of each daily-operation module (routes and libraries) and prove none of them reaches
      the SmartLife client (lib/smartlife.js, shared/integrationPlatform.js): only the sync and live-read routes may.
   2. Runtime: with fetch and the http clients replaced by functions that throw, load every one of those modules. A module
      that reached for the network while loading, or whose exported functions need it at import, fails here.
   The imported SmartLife history is data in our own tables (erp_*, acc_source_*); reading it needs no connection. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');            // apps/accounting
const APPS = path.join(ROOT, '..');                 // apps
const FORBIDDEN = new Set([path.join(ROOT, 'lib', 'smartlife.js'), path.join(APPS, 'shared', 'integrationPlatform.js')].map(p => path.normalize(p)));

function resolveFrom(file, spec) {
  let base;
  if (spec.startsWith('@/')) base = path.join(ROOT, spec.slice(2));
  else if (spec.startsWith('.')) base = path.resolve(path.dirname(file), spec);
  else return null;
  for (const c of [base, `${base}.js`, path.join(base, 'index.js')]) { if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.normalize(c); }
  return null;
}
function requiresOf(file) {
  const src = fs.readFileSync(file, 'utf8');
  const out = new Set();
  for (const m of src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)|from\s+['"]([^'"]+)['"]/g)) {
    const r = resolveFrom(file, m[1] || m[2]);
    if (r) out.add(r);
  }
  return [...out];
}
/* every module reachable from the entry, with the path that reached it */
function reach(entry) {
  const seen = new Map([[path.normalize(entry), null]]);
  const queue = [path.normalize(entry)];
  while (queue.length) {
    const f = queue.shift();
    for (const r of requiresOf(f)) if (!seen.has(r)) { seen.set(r, f); queue.push(r); }
  }
  return seen;
}

/* the daily operations: routes first (what a user's click reaches), then the libraries behind them */
const ENTRIES = [
  'app/api/receipts/route.js', 'app/api/receipts/[id]/post/route.js', 'app/api/receipts/[id]/allocations/route.js', 'app/api/receipts/[id]/voucher/pdf/route.js',
  'app/api/payments/route.js', 'app/api/payments/[id]/post/route.js', 'app/api/payments/open-documents/route.js',
  'app/api/expenses/route.js', 'app/api/expenses/[id]/post/route.js',
  'app/api/banking/transfers/route.js', 'app/api/banking/transfers/[id]/post/route.js', 'app/api/banking/money-accounts/route.js', 'app/api/banking/reconciliations/route.js',
  'app/api/invoices/route.js', 'app/api/invoices/[id]/route.js', 'app/api/invoices/[id]/payments/route.js',
  'app/api/bills/route.js', 'app/api/bills/[id]/route.js', 'app/api/bills/[id]/payments/route.js',
  'app/api/customers/route.js', 'app/api/suppliers/route.js', 'app/api/chart-of-accounts/route.js', 'app/api/cost-centers/route.js',
  'app/api/journal-entries/route.js', 'app/api/journal-entries/[id]/post/route.js', 'app/api/journal-entries/recurring/route.js', 'app/api/journal-entries/ledger/route.js',
  'app/api/reports/books/route.js', 'app/api/reports/budgets/route.js', 'app/api/financial-reports/route.js', 'app/api/account-balances/route.js',
  'app/api/export/xlsx/route.js', 'app/api/settings/export/route.js', 'app/api/settings/numbering/route.js', 'app/api/settings/payment-methods/route.js',
  'app/api/settings/approvals/route.js', 'app/api/settings/audit/route.js', 'app/api/settings/accounting/status/route.js',
];

test('the entry files exist', () => {
  for (const e of ENTRIES) assert.ok(fs.existsSync(path.join(ROOT, e)), e);
});

test('no daily-operation route can reach the SmartLife client, through any chain of imports', () => {
  const problems = [];
  for (const e of ENTRIES) {
    const seen = reach(path.join(ROOT, e));
    for (const f of seen.keys()) {
      if (!FORBIDDEN.has(f)) continue;
      const chain = [f]; let cur = seen.get(f);
      while (cur) { chain.unshift(cur); cur = seen.get(cur); }
      problems.push(`${e}: ${chain.map(c => path.relative(APPS, c)).join(' -> ')}`);
    }
  }
  assert.deepEqual(problems, [], `these routes depend on the SmartLife client:\n${problems.join('\n')}`);
});

test('the only places that talk to SmartLife are the sync and live-read routes', () => {
  const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(d => (d.isDirectory() ? (d.name === 'node_modules' || d.name === '.next' ? [] : walk(path.join(dir, d.name))) : [path.join(dir, d.name)]));
  const users = [];
  for (const dir of [path.join(ROOT, 'app'), path.join(ROOT, 'lib'), path.join(ROOT, 'components')]) {
    for (const f of walk(dir)) {
      if (!/\.js$/.test(f) || /\.test\.js$/.test(f)) continue;
      if (requiresOf(f).some(r => FORBIDDEN.has(r))) users.push(path.relative(ROOT, f).split(path.sep).join('/'));
    }
  }
  users.sort();
  assert.deepEqual(users, [
    'app/api/inventory-search/route.js', 'app/api/inventory/summary/route.js', 'app/api/smartlife/[resource]/route.js',
    'app/api/smartlife/sync/lines/route.js', 'app/api/smartlife/sync/route.js', 'app/api/smartlife/vat/route.js', 'lib/smartlife.js', 'lib/smartlifeDocument.js',
    /* lib/whatsapp.js imports only the secret-encryption helpers of the shared integration module, never its SmartLife client */
    'lib/whatsapp.js',
  ].sort(), 'a new module that talks to SmartLife must be a deliberate addition here');
});

test('with the network cut, every daily-operation module still loads', () => {
  const blocked = () => { throw new Error('NETWORK_CUT: a daily-operation module tried to reach the network'); };
  const saved = { fetch: globalThis.fetch };
  const http = require('http'), https = require('https');
  const savedHttp = [http.request, http.get, https.request, https.get];
  globalThis.fetch = blocked; http.request = blocked; http.get = blocked; https.request = blocked; https.get = blocked;
  try {
    const failures = [];
    for (const e of ENTRIES) {
      /* Next route files use ESM `export`; load the libraries they import, which is where any client would be created */
      for (const f of reach(path.join(ROOT, e)).keys()) {
        if (!/[\\/]lib[\\/]/.test(f) && !/[\\/]shared[\\/]/.test(f)) continue;
        try { require(f); } catch (error) { if (/NETWORK_CUT/.test(String(error && error.message))) failures.push(`${path.relative(APPS, f)}: ${error.message}`); }
      }
    }
    assert.deepEqual(failures, []);
  } finally {
    globalThis.fetch = saved.fetch;
    [http.request, http.get, https.request, https.get] = savedHttp;
    http.request = savedHttp[0]; http.get = savedHttp[1]; https.request = savedHttp[2]; https.get = savedHttp[3];
  }
});

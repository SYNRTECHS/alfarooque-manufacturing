'use strict';

/* Static checks of the pages against what they call. No browser and no database: the source files are read.

   Both checks come from defects found on 2026-12-14:
     - seven pages took `mutate` from useLiveData(), which returned { data, error, refresh } only, so every successful
       save ended in "mutate is not a function" and the list never reloaded;
     - the Settings page saved and deleted through /api/categories/<id>, /api/units/<id> and /api/brands/<id>, routes
       that do not exist (the id travels in the body or the query). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = file => fs.readFileSync(file, 'utf8');

function walk(dir, keep, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.next')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, keep, out);
    else if (keep(full)) out.push(full);
  }
  return out;
}

const CLIENT_FILES = [
  ...walk(path.join(ROOT, 'app'), f => /\.js$/.test(f) && !f.includes(`${path.sep}api${path.sep}`)),
  ...walk(path.join(ROOT, 'components'), f => /\.js$/.test(f)),
];
const rel = file => path.relative(ROOT, file).replace(/\\/g, '/');

/* Keys of the object literal a hook returns: `return { data, error, refresh, mutate: refresh };` */
function returnedKeys(file, fn) {
  const source = read(file);
  const body = source.slice(source.indexOf(`export function ${fn}`));
  const matches = [...body.matchAll(/\n {2}return \{([^}]*)\};/g)];
  assert.ok(matches.length > 0, `${fn}: no object return found`);
  return matches[matches.length - 1][1].split(',').map(part => part.split(':')[0].trim()).filter(Boolean);
}

for (const [hook, file] of [['useLiveData', 'lib/useLiveData.js'], ['useAllPages', 'lib/useAllPages.js']]) {
  test(`every key a page takes from ${hook}() is a key the hook returns`, () => {
    const returned = returnedKeys(path.join(ROOT, file), hook);
    const used = [];
    for (const clientFile of CLIENT_FILES) {
      for (const m of read(clientFile).matchAll(new RegExp(`const \\{([^}]*)\\} = ${hook}\\(`, 'g'))) {
        for (const part of m[1].split(',')) {
          const key = part.split(':')[0].trim();
          if (key) used.push({ key, file: rel(clientFile) });
        }
      }
    }
    assert.ok(used.length > 0);
    const missing = used.filter(u => !returned.includes(u.key)).map(u => `${u.file}: ${u.key}`);
    assert.deepEqual(missing, [], `${hook} returns { ${returned.join(', ')} }`);
  });
}

/* Route folders as patterns: app/api/products/[id]/route.js -> ['products', '*']. */
const ROUTES = walk(path.join(ROOT, 'app', 'api'), f => path.basename(f) === 'route.js')
  .map(f => path.relative(path.join(ROOT, 'app', 'api'), path.dirname(f)).split(path.sep).map(seg => (/^\[.*\]$/.test(seg) ? '*' : seg)));

function routeExists(apiPath) {
  const segments = apiPath.replace(/^\/api\//, '').split('/').filter(Boolean);
  return ROUTES.some(route => route.length === segments.length && route.every((seg, i) => seg === '*' || segments[i] === '*' || seg === segments[i]));
}

/* '/api/x/y?z=1'  `/api/x/${id}`  `/api/x${query}`  -> /api/x/y, /api/x/*, /api/x */
function apiPathsIn(source) {
  const found = [];
  for (const m of source.matchAll(/(['"`])(\/api\/[^'"`]*)\1?/g)) {
    let p = m[2];
    p = p.replace(/\/\$\{[^}]*\}/g, '/*');            // a path segment built from a value
    p = p.replace(/\$\{[\s\S]*$/, '');                // anything else interpolated is a query string
    p = p.split('?')[0].replace(/\/+$/, '');
    if (p.length > '/api/'.length - 1) found.push(p);
  }
  return found;
}

test('every /api path a page or component calls is a route that exists', () => {
  const missing = [];
  let checked = 0;
  for (const clientFile of CLIENT_FILES) {
    for (const apiPath of apiPathsIn(read(clientFile))) {
      checked += 1;
      if (!routeExists(apiPath)) missing.push(`${rel(clientFile)}: ${apiPath}`);
    }
  }
  assert.ok(checked > 40, `only ${checked} calls found: the scanner is not reading the pages`);
  assert.deepEqual(missing, []);
});

test('the scanner itself: dynamic segments, query strings, and a path that does not exist', () => {
  assert.deepEqual(apiPathsIn("fetch(`/api/products/${form.id}`); fetch('/api/units?active=true'); fetch(`/api/locations${q}`)"), ['/api/products/*', '/api/units', '/api/locations']);
  assert.equal(routeExists('/api/products/*'), true);
  assert.equal(routeExists('/api/goods-receipts'), true);
  assert.equal(routeExists('/api/brands/*'), false);                                         // what Settings used to call
  assert.equal(routeExists('/api/no-such-route'), false);
});

test('the Settings page reaches the master routes the way they are written: id in the body (PUT) and in the query (DELETE)', () => {
  const source = read(path.join(ROOT, 'app', '(protected)', 'settings', 'page.js'));
  assert.equal(/\$\{endpoint\}\/\$\{/.test(source), false, 'no /api/<kind>/<id> call');
  assert.match(source, /\$\{endpoint\}\?id=/);
  assert.match(source, /rolesData\?\.my_role/);                                              // the route answers my_role, not myRole
});

test('every page under (protected) is covered by the middleware matcher, so none can be opened without a session', () => {
  const middleware = read(path.join(ROOT, 'middleware.js'));
  const matcher = [...middleware.slice(middleware.indexOf('matcher:')).matchAll(/'\/([a-z-]+)\/:path\*'/g)].map(m => m[1]);
  const top = fs.readdirSync(path.join(ROOT, 'app', '(protected)'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  assert.deepEqual(top.filter(name => !matcher.includes(name)), []);
});

/* ── Codex inv-2 (2026-12-17) ─────────────────────────────────────────────────────────────────────────────────────── */

test('inv-2 #16: the categories, products and settings lists show loading, failed (Try again) and empty as separate states', () => {
  const TABLES = { categories: ['categories', 'subcategories', 'units'], products: ['products'], settings: ['categories', 'units', 'brands'] };
  for (const [page, endpoints] of Object.entries(TABLES)) {
    const source = read(path.join(ROOT, 'app', '(protected)', page, 'page.js'));
    const lists = [...source.matchAll(/const \{ ([^}]*) \} = useLiveData\(['`]\/api\/([a-z]+)/g)].filter(m => endpoints.includes(m[2]));
    assert.equal(lists.length, endpoints.length, page);
    for (const [, names] of lists) assert.match(names, /error: \w+/, `${page}: a list read without its error`);
    assert.match(source, /master\.retry/, `${page}: no Try again`);
    assert.match(source, /aria-busy="true"/, `${page}: no loading state`);
    assert.match(source, /common\.noData/, `${page}: no empty state`);
  }
});

test('inv-2/inv-3: the purchase order form sends an Idempotency-Key, kept across a failed or uncertain save and a reopened form, renewed only after a saved order', () => {
  const source = read(path.join(ROOT, 'app', '(protected)', 'purchase-orders', 'page.js'));
  assert.match(source, /'Idempotency-Key': idemKey/);
  assert.match(source, /onClick=\{\(\) => setModal\('add'\)\}/);
  assert.equal((source.match(/setIdemKey\(newIdempotencyKey\(\)\)/g) || []).length, 1, 'the key changes in one place only: after a saved order');
  const submit = source.slice(source.indexOf("fetch('/api/purchase-orders', {"), source.indexOf('const doAction'));
  assert.ok(submit.indexOf('setIdemKey(newIdempotencyKey())') > submit.indexOf('if (!res.ok) throw'), 'the key is renewed only after a successful save');
});

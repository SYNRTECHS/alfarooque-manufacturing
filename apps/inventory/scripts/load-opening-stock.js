#!/usr/bin/env node
'use strict';

/* SmartLife stock snapshot -> opening stock in Inventory.

   DRY RUN IS THE DEFAULT: without --apply nothing is written to the database. The dry run READS inv_products (to map
   SmartLife item ids) and writes the plan and the exceptions as CSV and JSON next to the snapshot.

   Usage (from apps/inventory):
     node scripts/load-opening-stock.js <snapshot-dir> --as-of YYYY-MM-DD [options]

   <snapshot-dir>  the archive folder holding branches.jsonl, balances.jsonl and MANIFEST.json (read-only captures of the
                   SmartLife reports products_branches_quantities_report and products_balances).

   Options
     --include-uncosted   also load quantities whose cost the movement log does not give, with cost 0 (valued at 0)
     --apply              write. Needs ALL of:
                            INV_IMPORT_SUPABASE_URL                 exactly https://yvzczhyluzkuhsnfckob.supabase.co
                            INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY    its service role key
                            --confirm-project yvzczhyluzkuhsnfckob  the project ref, typed again
   The connection comes ONLY from the two INV_IMPORT_* variables; no .env file is read. The load creates the two
   warehouses if missing and posts one stock adjustment per product and warehouse through inv_post_adjustment, with an
   idempotency key: running it again changes nothing. No journal entry is posted. Nothing is deleted.
   Do not run --apply before the opening stock has been approved. */

const fs = require('fs');
const path = require('path');
const stock = require('../lib/openingStock');

const REF = 'yvzczhyluzkuhsnfckob';
const URL_OK = `https://${REF}.supabase.co`;

function args(argv) {
  const o = { dir: null, asOf: null, includeUncosted: false, apply: false, confirm: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--as-of') o.asOf = argv[i += 1];
    else if (a === '--confirm-project') o.confirm = argv[i += 1];
    else if (a === '--include-uncosted') o.includeUncosted = true;
    else if (a === '--apply') o.apply = true;
    else if (a.startsWith('--')) throw new Error(`Unknown option ${a}.`);
    else if (!o.dir) o.dir = a;
    else throw new Error('One snapshot directory only.');
  }
  if (!o.dir) throw new Error('Give the snapshot directory.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(o.asOf || '')) throw new Error('--as-of YYYY-MM-DD is required.');
  return o;
}

/* A minimal Supabase REST client: just the calls the loader makes. */
function client(url, key) {
  const h = { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' };
  async function call(method, pathAndQuery, body, extra = {}) {
    const res = await fetch(`${url}${pathAndQuery}`, { method, headers: { ...h, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch (_) { /* keep null */ }
    if (!res.ok) return { data: null, error: { message: (data && (data.message || data.hint)) || `HTTP ${res.status}`, code: data && data.code } };
    return { data, error: null };
  }
  const from = table => {
    const st = { q: [], single: false, op: 'select', payload: null, sel: '*' };
    const run = async () => {
      if (st.op === 'insert') { const r = await call('POST', `/rest/v1/${table}${st.sel ? `?select=${st.sel}` : ''}`, st.payload, { Prefer: 'return=representation' }); return st.single && r.data ? { data: r.data[0], error: r.error } : r; }
      const r = await call('GET', `/rest/v1/${table}?select=${st.sel}${st.q.length ? `&${st.q.join('&')}` : ''}`);
      return st.single && r.data ? { data: r.data[0] || null, error: r.error } : r;
    };
    const api = {
      select(c) { st.sel = c || '*'; return api; }, eq(c, v) { st.q.push(`${c}=eq.${encodeURIComponent(v)}`); return api; },
      insert(p) { st.op = 'insert'; st.payload = p; return api; }, single() { st.single = true; return run(); }, maybeSingle() { st.single = true; return run(); },
      then(res, rej) { return run().then(res, rej); },
    };
    return api;
  };
  return { from, rpc: (fn, args) => call('POST', `/rest/v1/rpc/${fn}`, args) };
}

async function allProducts(c) {
  const map = new Map();
  for (let off = 0; ; off += 1000) {
    const r = await fetch(`${c.url}/rest/v1/inv_products?select=id,source_record_id,name&source_system=eq.smartlife&order=source_record_id`, { headers: { ...c.h, Range: `${off}-${off + 999}`, 'Range-Unit': 'items' } });
    if (!r.ok) throw new Error(`inv_products read failed: HTTP ${r.status}`);
    const rows = await r.json();
    for (const p of rows) map.set(String(p.source_record_id), { id: p.id, name: p.name });
    if (rows.length < 1000) break;
  }
  return map;
}

(async () => {
  const o = args(process.argv.slice(2));
  const read = f => fs.readFileSync(path.join(o.dir, f), 'utf8');
  const manifest = JSON.parse(read('MANIFEST.json'));
  const branchRows = stock.parseJsonl(read('branches.jsonl')), balanceRows = stock.parseJsonl(read('balances.jsonl'));
  const url = process.env.INV_IMPORT_SUPABASE_URL, key = process.env.INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Set INV_IMPORT_SUPABASE_URL and INV_IMPORT_SUPABASE_SERVICE_ROLE_KEY (reads inv_products, even in a dry run).');
  if (url !== URL_OK) throw new Error(`INV_IMPORT_SUPABASE_URL must be exactly ${URL_OK}.`);
  if (o.apply && o.confirm !== REF) throw new Error(`--apply needs --confirm-project ${REF}.`);
  const c = client(url, key); c.url = url; c.h = { apikey: key, Authorization: `Bearer ${key}` };
  const products = await allProducts(c);
  const plan = stock.buildPlan({ branchRows, balanceRows, products, includeUncosted: o.includeUncosted });
  const stem = path.join(o.dir, `opening-stock-plan-${o.asOf}`);
  const q = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  fs.writeFileSync(`${stem}.csv`, `﻿warehouse,source_product_id,code,name,qty,unit_cost,value,uncosted\n${plan.lines.map(l => [l.warehouse, l.source_product_id, l.code, l.name, l.qty, l.unit_cost, l.value, l.uncosted].map(q).join(',')).join('\n')}\n`);
  fs.writeFileSync(`${stem}-exceptions.json`, JSON.stringify(plan.exceptions, null, 1));
  fs.writeFileSync(`${stem}-summary.json`, JSON.stringify({ as_of: o.asOf, snapshot_manifest: manifest.files, totals: plan.totals }, null, 1));
  console.log(JSON.stringify({ as_of: o.asOf, products_in_inventory: products.size, ...plan.totals }, null, 1));
  if (!o.apply) { console.log('DRY RUN: nothing was written to the database. Files:', `${stem}.csv`, `${stem}-exceptions.json`); return; }
  const sha = manifest.files['branches.jsonl'].sha256 + manifest.files['balances.jsonl'].sha256;
  const res = await stock.applyPlan(c, plan, { apply: true, asOf: o.asOf, archiveSha: sha });
  console.log(JSON.stringify(res));
  if (res.failed.length) process.exitCode = 1;
})().catch(e => { console.error(e.message); process.exit(1); });

'use strict';

/* Opening stock: from the captured SmartLife snapshot to the Inventory stock tables.

   Inputs (read-only captures, kept in the archive folder with their sha256):
     branches.jsonl  products_branches_quantities_report: the quantity on hand of every product in every warehouse
     balances.jsonl  products_balances: per product the movement-log balance, the average unit cost and the stock value
   Nothing is estimated. A quantity comes from the warehouse report, a cost only from the movement log's average cost.
   What cannot be loaded without inventing a number is listed as an exception and left out:
     negative_quantity   stock cannot go below zero here; the quantity is not loaded
     unmapped_product    the SmartLife item is not in inv_products (source_record_id), so there is nothing to attach it to
     no_cost             a positive quantity whose cost the log does not give; held back unless includeUncosted is set,
                         in which case it is loaded with cost 0 and valued at 0, never at a guessed price
     balance_only        the log shows a balance for a product the warehouse report has no row for
   And one flag that does not hold anything back: log_mismatch (the warehouse quantity differs from the log balance).

   The load goes through inv_post_adjustment (supabase/inv-schema-v13-stock-transactions.sql), the stock engine every
   other stock change uses, one adjustment per product and warehouse with an idempotency key, so a movement, the stock
   row, the average cost and the product's total are written the usual way and running it again changes nothing.
   No journal entry is posted: the stock value is already in the ledger through the opening balances. */

const TOLERANCE = 0.0005;
const r4 = n => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
const r2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

function parseJsonl(text) {
  return String(text || '').split('\n').filter(l => l.trim()).flatMap(l => { const j = JSON.parse(l); return Array.isArray(j.rows) ? j.rows : []; });
}

/* products: Map(source product id -> { id, name }); warehouses: Map(source warehouse id -> inventory warehouse uuid or null) */
function buildPlan({ branchRows, balanceRows, products, includeUncosted = false }) {
  const balances = new Map((balanceRows || []).map(r => [String(r.product_id), r]));
  const lines = [], exceptions = [];
  const seen = new Set();
  const exception = (kind, row, extra = {}) => exceptions.push({ kind, source_product_id: String(row.product_id), code: row.product_code || row.code || null, name: row.product_name || row.name || null, ...extra });
  for (const row of branchRows || []) {
    const id = String(row.product_id);
    seen.add(id);
    const bal = balances.get(id);
    const product = products.get(id);
    if (bal && Math.abs(Number(bal.balance) - Number(row.total_quantity)) > TOLERANCE) {
      exceptions.push({ kind: 'log_mismatch', source_product_id: id, code: row.product_code, name: row.product_name, warehouse_quantity: Number(row.total_quantity), log_balance: Number(bal.balance), loaded: false });
    }
    for (const [wh, b] of Object.entries(row.branches || {})) {
      const qty = Number(b.quantity);
      if (!qty) continue;
      if (qty < 0) { exception('negative_quantity', row, { warehouse: wh, quantity: qty }); continue; }
      if (!product) { exception('unmapped_product', row, { warehouse: wh, quantity: qty }); continue; }
      const cost = bal && Number(bal.avg_unit_cost) > 0 ? r4(bal.avg_unit_cost) : null;
      if (cost === null && !includeUncosted) { exception('no_cost', row, { warehouse: wh, quantity: qty }); continue; }
      lines.push({ source_product_id: id, product_id: product.id, code: row.product_code, name: row.product_name, warehouse: String(wh), warehouse_name: b.name || null,
        qty: r4(qty), unit_cost: cost === null ? 0 : cost, value: r2(qty * (cost === null ? 0 : cost)), uncosted: cost === null, key: `opening-stock:${wh}:${id}` });
    }
  }
  for (const [id, bal] of balances) {
    if (seen.has(id) || !Number(bal.balance)) continue;
    exceptions.push({ kind: 'balance_only', source_product_id: id, code: bal.code, name: bal.name, log_balance: Number(bal.balance) });
  }
  const perWarehouse = {};
  for (const l of lines) {
    const w = perWarehouse[l.warehouse] || (perWarehouse[l.warehouse] = { name: l.warehouse_name, lines: 0, quantity: 0, value: 0 });
    w.lines++; w.quantity = r4(w.quantity + l.qty); w.value = r2(w.value + l.value);
  }
  const snapshotValue = r2((balanceRows || []).reduce((s, r) => s + (Number(r.stock_value) || 0), 0));
  const loadedValue = r2(lines.reduce((s, l) => s + l.value, 0));
  const counts = {};
  for (const e of exceptions) counts[e.kind] = (counts[e.kind] || 0) + 1;
  return { lines, exceptions, totals: { lines: lines.length, quantity: r4(lines.reduce((s, l) => s + l.qty, 0)), value: loadedValue, per_warehouse: perWarehouse,
    snapshot_value: snapshotValue, value_not_loaded: r2(snapshotValue - loadedValue), exceptions: counts } };
}

/* Warehouses the plan needs, by SmartLife id: the code is the SmartLife id, the name the SmartLife name. */
async function ensureWarehouses(sb, plan) {
  const wanted = new Map();
  for (const l of plan.lines) wanted.set(l.warehouse, l.warehouse_name || `SmartLife ${l.warehouse}`);
  const map = new Map();
  for (const [code, name] of wanted) {
    const found = await sb.from('inv_warehouses').select('id,code').eq('code', code).maybeSingle();
    if (found.error) throw new Error(`warehouse lookup failed: ${found.error.message}`);
    if (found.data) { map.set(code, found.data.id); continue; }
    const made = await sb.from('inv_warehouses').insert({ code, name, name_ar: name, notes: 'Created by the opening stock load from SmartLife warehouse ' + code }).select('id').single();
    if (made.error) throw new Error(`warehouse create failed: ${made.error.message}`);
    map.set(code, made.data.id);
  }
  return map;
}

/* Writes the plan. Dry run by default (apply false): reads nothing, writes nothing, returns what it would do. */
async function applyPlan(sb, plan, { apply = false, asOf, archiveSha = null, actor = null } = {}) {
  if (!apply) return { dry_run: true, would_load: plan.lines.length, totals: plan.totals };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf || '')) throw new Error('asOf (the snapshot date) is required to load opening stock.');
  const warehouses = await ensureWarehouses(sb, plan);
  const out = { dry_run: false, loaded: 0, replayed: 0, failed: [] };
  const reference = `OPENING-STOCK-${asOf}`;
  const notes = `Opening stock from the SmartLife snapshot of ${asOf}${archiveSha ? ` (sha256 ${String(archiveSha).slice(0, 16)})` : ''}`;
  for (const l of plan.lines) {
    const res = await sb.rpc('inv_post_adjustment', {
      p_payload: { warehouse_id: warehouses.get(l.warehouse), product_id: l.product_id, qty_adjustment: l.qty, cost: l.unit_cost, reference, notes },
      p_actor: actor, p_idempotency_key: `${l.key}:${asOf}`,
    });
    if (res.error) { out.failed.push({ source_product_id: l.source_product_id, warehouse: l.warehouse, error: res.error.message }); continue; }
    if (res.data && res.data.replayed) out.replayed++; else out.loaded++;
  }
  return out;
}

module.exports = { parseJsonl, buildPlan, ensureWarehouses, applyPlan, TOLERANCE };

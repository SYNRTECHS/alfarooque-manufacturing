'use strict';

const { getDb } = require('@/lib/db');
const { json, send, requireAction } = require('@/lib/http');
const { postAdjustment } = require('@/lib/stockDocuments');
const { idempotencyKeyOf } = require('@/lib/stockTransactions');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { searchParams } = new URL(req.url);
  const warehouseId = searchParams.get('warehouse_id');
  const type = searchParams.get('type') || 'all'; // 'product' | 'material' | 'all'
  const search = searchParams.get('search') || '';
  const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
  const limit = Math.min(200, parseInt(searchParams.get('limit') || '50', 10));
  const offset = (page - 1) * limit;

  let q = sb.from('inv_stock')
    .select('*, inv_products(id, name, sku), inv_materials(id, name, material_code), inv_warehouses(name), inv_locations(name)', { count: 'exact' });
  if (warehouseId) q = q.eq('warehouse_id', warehouseId);
  if (type === 'product') q = q.not('product_id', 'is', null);
  if (type === 'material') q = q.not('material_id', 'is', null);

  const { data, count, error } = await q.order('updated_at', { ascending: false }).range(offset, offset + limit - 1);
  if (error) return json({ error: 'Could not load stock.' }, 500);

  let rows = data || [];
  if (search) {
    const s = search.toLowerCase();
    rows = rows.filter(r =>
      r.inv_products?.name?.toLowerCase().includes(s) ||
      r.inv_products?.sku?.toLowerCase().includes(s) ||
      r.inv_materials?.name?.toLowerCase().includes(s) ||
      r.inv_materials?.material_code?.toLowerCase().includes(s)
    );
  }

  return json({ stock: rows, total: count || 0, page, limit });
}

/* Quantity adjustment. One database transaction (inv_post_adjustment, supabase/inv-schema-v13-stock-transactions.sql):
   item and warehouse must be Inventory's own, no quantity below zero or below what is reserved, movement and
   denormalised total in the same transaction. See lib/stockDocuments.js. */
export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  /* Idempotency-Key header (or body.idempotency_key): a retried POST returns the first document instead of a second one. */
  const idem = idempotencyKeyOf(req, body);
  if (idem.response) return send(idem.response);
  return send(await postAdjustment(getDb(), session, body, { idempotencyKey: idem.key }));
}

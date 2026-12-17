'use strict';

const { getDb } = require('@/lib/db');
const { json, send, requireAction } = require('@/lib/http');
const { createPurchaseOrder } = require('@/lib/purchasing');
const { idempotencyKeyOf } = require('@/lib/stockTransactions');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { searchParams } = new URL(req.url);
  const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
  const limit = Math.min(100, parseInt(searchParams.get('limit') || '50', 10));
  const offset = (page - 1) * limit;
  const status = searchParams.get('status');

  let q = sb.from('inv_purchase_orders')
    .select('*, inv_suppliers(name), platform_users!created_by(full_name), inv_purchase_order_items(*)', { count: 'exact' });
  if (status) q = q.eq('status', status);

  const { data, count, error } = await q.order('created_at', { ascending: false }).range(offset, offset + limit - 1);
  if (error) return json({ error: 'Could not load purchase orders.' }, 500);
  return json({ orders: data || [], total: count || 0, page, limit });
}

/* The rules live in lib/purchasing.js (real columns only, supplier from the shared master, lines validated). */
export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  /* Idempotency-Key header (or body.idempotency_key): a retried POST returns the first document instead of a second one. */
  const idem = idempotencyKeyOf(req, body);
  if (idem.response) return send(idem.response);
  return send(await createPurchaseOrder(getDb(), session, body, { idempotencyKey: idem.key }));
}

'use strict';

const { getDb } = require('@/lib/db');
const { json, send, requireAction } = require('@/lib/http');
const { createReservation } = require('@/lib/stockDocuments');
const { idempotencyKeyOf } = require('@/lib/stockTransactions');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { searchParams } = new URL(req.url);
  const status = searchParams.get('status') || 'active';
  const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
  const limit = Math.min(100, parseInt(searchParams.get('limit') || '50', 10));
  const offset = (page - 1) * limit;

  let q = sb.from('inv_stock_reservations')
    .select('*, inv_products(name, sku), inv_materials(name, material_code), inv_warehouses(name), platform_users!reserved_by(full_name)', { count: 'exact' });
  if (status !== 'all') q = q.eq('status', status);

  const { data, count, error } = await q.order('created_at', { ascending: false }).range(offset, offset + limit - 1);
  if (error) return json({ error: 'Could not load reservations.' }, 500);
  return json({ reservations: data || [], total: count || 0, page, limit });
}

/* Reservation (a hold on stock). The rules live in lib/stockDocuments.js. */
export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  /* Idempotency-Key header (or body.idempotency_key): a retried POST returns the first document instead of a second one. */
  const idem = idempotencyKeyOf(req, body);
  if (idem.response) return send(idem.response);
  return send(await createReservation(getDb(), session, body, { idempotencyKey: idem.key }));
}

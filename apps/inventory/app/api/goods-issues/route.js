'use strict';

const { getDb } = require('@/lib/db');
const { json, send, requireAction } = require('@/lib/http');
const { postGoodsIssue } = require('@/lib/stockDocuments');
const { idempotencyKeyOf } = require('@/lib/stockTransactions');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { searchParams } = new URL(req.url);
  const page = Math.max(1, parseInt(searchParams.get('page') || '1', 10));
  const limit = Math.min(100, parseInt(searchParams.get('limit') || '50', 10));
  const offset = (page - 1) * limit;

  const { data, count, error } = await sb.from('inv_goods_issues')
    .select('*, inv_warehouses(name), platform_users!issued_by(full_name), inv_goods_issue_items(*, inv_products(name, sku), inv_materials(name, material_code))', { count: 'exact' })
    .order('issue_date', { ascending: false }).range(offset, offset + limit - 1);
  if (error) return json({ error: 'Could not load goods issues.' }, 500);
  return json({ issues: data || [], total: count || 0, page, limit });
}

/* Goods issue (SmartLife: stock exchange order). The rules live in lib/stockDocuments.js. */
export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  /* Idempotency-Key header (or body.idempotency_key): a retried POST returns the first document instead of a second one. */
  const idem = idempotencyKeyOf(req, body);
  if (idem.response) return send(idem.response);
  return send(await postGoodsIssue(getDb(), session, body, { idempotencyKey: idem.key }));
}

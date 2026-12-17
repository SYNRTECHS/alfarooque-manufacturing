'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { saveDraft, capabilities, errorResponse } = require('@/lib/nativeDocuments');
const fromPurchaseOrder = require('@/lib/billFromPurchaseOrder');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const url = new URL(req.url);
  const q = url.searchParams;
  const search = (q.get('search') || '').trim();
  const status = q.get('status') || '';
  const dateFrom = q.get('dateFrom') || '';
  const dateTo = q.get('dateTo') || '';
  const page = Math.max(1, parseInt(q.get('page') || '1', 10));
  const pageSize = Math.min(500, Math.max(1, parseInt(q.get('pageSize') || '25', 10)));

  const sb = getDb();
  let query = sb.from('acc_bills').select('*', { count: 'exact' });
  if (status) query = query.eq('status', status);
  if (search) query = query.or(`bill_number.ilike.%${search}%,vendor_name.ilike.%${search}%`);
  if (dateFrom) query = query.gte('bill_date', dateFrom);
  if (dateTo) query = query.lte('bill_date', dateTo);
  query = query.order('bill_date', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);

  const { data, error, count } = await query;
  if (error) { console.error('[bills] list failed:', error.message); return json({ error: 'Could not load bills.' }, 500); }
  return json({ bills: data || [], total: count || 0, page, pageSize, capabilities: await capabilities(sb).catch(() => null) });
}

const DESTINATIONS = ['warehouse', 'project', 'asset'];

/* Create (or replay) a native DRAFT bill. Totals are computed by the database in exact decimals; the number is assigned only
   when the bill is issued. The purchase destination (stock receipt, asset registration) is recorded but NOT applied here: the
   old code wrote stock and asset rows on draft save, non-atomically and without idempotency. Those effects stay gated until the
   cutover/posting rules are approved (docs/accounting-native-migration.md). */
export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  if (body.destination_type && !DESTINATIONS.includes(body.destination_type)) return json({ error: 'Invalid purchase destination.' }, 400);
  if (body.destination_type === 'warehouse' && !body.destination_warehouse_id) return json({ error: 'A warehouse is required for this destination.' }, 400);
  try {
    /* From an Inventory purchase order: linked, one live bill per order, never moves stock (lib/billFromPurchaseOrder.js). */
    const fromOrder = body.purchase_order_id !== undefined && body.purchase_order_id !== null;
    const result = fromOrder
      ? await fromPurchaseOrder.save(getDb(), body.purchase_order_id, body, session.sub, req.headers.get('idempotency-key'))
      : await saveDraft(getDb(), 'bill', body, session.sub, { headerKey: req.headers.get('idempotency-key') });
    return json({ bill: result.bill, lines: result.lines, replayed: !!result.replayed }, result.replayed ? 200 : 201);
  } catch (error) { return errorResponse(json, error); }
}

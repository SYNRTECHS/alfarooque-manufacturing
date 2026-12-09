'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { saveDraft, capabilities, errorResponse } = require('@/lib/nativeDocuments');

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
  let query = sb.from('acc_invoices').select('*', { count: 'exact' });
  if (status) query = query.eq('status', status);
  if (search) query = query.or(`invoice_number.ilike.%${search}%,customer_name.ilike.%${search}%`);
  if (dateFrom) query = query.gte('invoice_date', dateFrom);
  if (dateTo) query = query.lte('invoice_date', dateTo);
  query = query.order('invoice_date', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);

  let { data, error, count } = await query;
  if (error) { console.error('[invoices] list failed:', error.message); return json({ error: 'Could not load invoices.' }, 500); }
  if (!count) {
    let legacy = sb.from('orders').select('*', { count: 'exact' }).eq('is_deleted', false);
    if (search) legacy = legacy.or(`order_no.ilike.%${search}%,guest_name.ilike.%${search}%`);
    if (status) legacy = legacy.eq('payment_status', status);
    /* Legacy `orders` has no invoice_date column of its own — it's mapped
       from created_at (a timestamptz) below, so the end bound is pushed to
       the last instant of that local calendar date, same convention as
       every other route here, to avoid silently dropping same-day rows. */
    if (dateFrom) legacy = legacy.gte('created_at', dateFrom);
    if (dateTo) legacy = legacy.lte('created_at', `${dateTo}T23:59:59.999`);
    const legacyRes = await legacy.order('created_at', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);
    if (!legacyRes.error) {
      data = (legacyRes.data || []).map(row => ({ ...row, invoice_number: row.order_no, customer_name: row.guest_name, customer_email: row.guest_email, invoice_date: row.created_at, total_amount: row.grand_total, status: row.payment_status || row.status, source_table: 'orders' }));
      count = legacyRes.count || 0;
    }
  }
  return json({ invoices: data || [], total: count || 0, page, pageSize, capabilities: await capabilities(sb).catch(() => null) });
}

/* Create (or replay) a native DRAFT invoice. Totals come from the database in exact decimals and the invoice number is
   assigned only when the invoice is issued. A repeated request with the same Idempotency-Key returns the same draft. */
export async function POST(req) {
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  try {
    const result = await saveDraft(getDb(), 'invoice', body, session.sub, { headerKey: req.headers.get('idempotency-key') });
    return json({ invoice: result.invoice, lines: result.lines, replayed: !!result.replayed }, result.replayed ? 200 : 201);
  } catch (error) { return errorResponse(json, error); }
}

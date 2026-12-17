'use strict';

const { getDb } = require('@/lib/db');
const { json, requireSession, requireDelete , requireAction } = require('@/lib/http');
const flow = require('@/lib/salesOrderFlow');

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const sb = getDb();
  const { data: so, error } = await sb.from('sales_orders').select('*').eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load sales order.' }, 500);
  if (!so) return json({ error: 'Sales order not found.' }, 404);

  const { data: lines, error: linesError } = await sb.from('sales_order_lines')
    .select('*, inv_products(name, sku), inv_materials(name, material_code), inv_warehouses(name)')
    .eq('sales_order_id', params.id);
  if (linesError) return json({ error: 'Could not load the order lines.' }, 500);

  let quotation = null, project = null, invoice = null;
  if (so.quotation_id) { const { data } = await sb.from('qt_quotations').select('id, quote_number, status').eq('id', so.quotation_id).maybeSingle(); quotation = data || null; }
  if (so.project_id) { const { data } = await sb.from('pm_projects').select('id, project_name, status').eq('id', so.project_id).maybeSingle(); project = data || null; }
  if (so.invoice_id) { const { data } = await sb.from('acc_invoices').select('id, invoice_number, status, total_amount').eq('id', so.invoice_id).maybeSingle(); invoice = data || null; }

  return json({ salesOrder: so, lines: lines || [], quotation, project, invoice });
}

/* Reserve, deliver, invoice, mark paid and cancel are each ONE database transaction (so_transition,
   supabase/inv-schema-v14-sales-order-transitions.sql, called through lib/salesOrderFlow.js). */

export async function PATCH(req, { params }) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;

  const sb = getDb();
  const body = await req.json().catch(() => ({}));
  const action = body.action;

  if (action && flow.ACTIONS[action]) {
    try {
      const salesOrder = await flow.transition(sb, params.id, action, session);
      return json({ salesOrder });
    } catch (err) {
      if (err instanceof flow.FlowError) return json({ error: err.message }, err.status);
      console.error('[sales-order]', err && err.message);
      return json({ error: 'The action could not be completed.' }, 500);
    }
  }

  if (action) return json({ error: 'Unknown action.' }, 400);
  const EDITABLE = ['customer_name', 'notes', 'currency', 'total_amount'];
  const patch = {};
  EDITABLE.forEach(f => { if (body[f] !== undefined) patch[f] = body[f]; });
  if (Object.keys(patch).length === 0) return json({ error: 'Nothing to update.' }, 400);
  patch.updated_at = new Date().toISOString();
  /* Customer, currency and total change only while the order is Draft (one statement: no race with an action). */
  const { data: changed, error: updateError } = await sb.from('sales_orders').update(patch).eq('id', params.id).eq('status', 'Draft').select('id');
  if (updateError) return json({ error: 'Could not update sales order.' }, 500);
  if (!changed || changed.length !== 1) return json({ error: 'Only a Draft order can be edited (or the order was not found).' }, 409);

  const { data: updated } = await sb.from('sales_orders').select('*').eq('id', params.id).maybeSingle();
  return json({ salesOrder: updated });
}

export async function DELETE(req, { params }) {
  const { response } = await requireDelete(req);
  if (response) return response;

  const sb = getDb();
  /* One statement: only a Draft order is deleted, so a reserve or invoice that commits first wins. */
  const { data: deleted, error } = await sb.from('sales_orders').delete().eq('id', params.id).eq('status', 'Draft').select('id');
  if (error) return json({ error: 'Could not delete sales order.' }, 500);
  if (!deleted || deleted.length !== 1) return json({ error: 'Only a Draft order can be deleted (or the order was not found).' }, 409);
  return json({ ok: true });
}

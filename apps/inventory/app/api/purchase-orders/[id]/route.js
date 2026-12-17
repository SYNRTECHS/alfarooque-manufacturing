'use strict';

const { getDb } = require('@/lib/db');
const { json, send, requireDelete, requireAction } = require('@/lib/http');
const { updatePurchaseOrder, deletePurchaseOrder } = require('@/lib/purchasing');
const { getInvRole, can } = require('@/lib/perms');

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { data, error } = await sb.from('inv_purchase_orders')
    .select('*, inv_suppliers(name, email, phone), inv_purchase_order_items(*, inv_products(name, sku), inv_materials(name, material_code))')
    .eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load purchase order.' }, 500);
  if (!data) return json({ error: 'Purchase order not found.' }, 404);
  return json({ order: data });
}

/* Edit a pending order, or { action: 'send' | 'cancel' } (approve permission). The rules live in lib/purchasing.js. */
export async function PUT(req, { params }) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const sb = getDb();
  const invRole = await getInvRole(sb, session);
  const body = await req.json().catch(() => ({}));
  return send(await updatePurchaseOrder(sb, session, params.id, body, { canApprove: can(invRole, 'approve') }));
}

export async function DELETE(req, { params }) {
  const { response } = await requireDelete(req);
  if (response) return response;
  return send(await deletePurchaseOrder(getDb(), params.id));
}

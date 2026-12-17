'use strict';

const { getDb } = require('@/lib/db');
const { json, requireDelete, requireAction, deactivationAllowed } = require('@/lib/http');
const { warehousePatch, deactivationRefused } = require('@/lib/masterData');

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { data, error } = await sb.from('inv_warehouses').select('*, inv_locations(*)').eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load warehouse.' }, 500);
  if (!data) return json({ error: 'Warehouse not found.' }, 404);
  return json({ warehouse: data });
}

export async function PUT(req, { params }) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const sb = getDb();

  const { data: existing } = await sb.from('inv_warehouses').select('id, is_active').eq('id', params.id).maybeSingle();
  if (!existing) return json({ error: 'This warehouse is sourced from SmartLife and cannot be edited here.' }, 403);

  const body = await req.json().catch(() => ({}));
  /* Only the fields the body sends change (lib/masterData.js warehousePatch). Writing is_active: false needs the delete
     permission, like DELETE (deactivationRefused). */
  const built = warehousePatch(body);
  if (built.response) return json(built.response.body, built.response.status);
  const refused = deactivationRefused(existing, built.patch, built.patch.is_active === false && await deactivationAllowed(req, session, body));
  if (refused) return json(refused.body, refused.status);
  if (Object.keys(built.patch).length === 0) return json({ ok: true });
  const { error } = await sb.from('inv_warehouses').update({ ...built.patch, updated_at: new Date().toISOString() }).eq('id', params.id);
  if (error) return json({ error: 'Could not update warehouse.' }, 500);
  return json({ ok: true });
}

export async function DELETE(req, { params }) {
  const { response, session } = await requireDelete(req);
  if (response) return response;
  const sb = getDb();

  const { data: existing } = await sb.from('inv_warehouses').select('id').eq('id', params.id).maybeSingle();
  if (!existing) return json({ error: 'This warehouse is sourced from SmartLife and cannot be edited here.' }, 403);

  const { error } = await sb.from('inv_warehouses').update({ is_active: false }).eq('id', params.id);
  if (error) return json({ error: 'Could not deactivate warehouse.' }, 500);
  return json({ ok: true });
}

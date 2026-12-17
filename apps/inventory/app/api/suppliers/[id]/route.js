'use strict';

const { getDb } = require('@/lib/db');
const { json, requireDelete, requireAction, deactivationAllowed } = require('@/lib/http');
const { locateSupplier, SHARED_READ_ONLY } = require('@/lib/supplierMaster');
const { supplierPatch, deactivationRefused } = require('@/lib/masterData');

/* A supplier of the shared master (qt_suppliers) is shown from the master and is read-only here; one that exists only
   in Inventory is edited and deactivated here. Before, Edit / Deactivate on a shared supplier matched no row in
   inv_suppliers and still answered "ok". */
async function locate(sb, id) {
  const found = await locateSupplier(sb, id);
  if (found.failure) { console.error('[suppliers] lookup failed:', found.failure.message); return { response: json({ error: 'Could not load supplier.' }, 500) }; }
  if (found.missing || found.removed) return { response: json({ error: 'Supplier not found.' }, 404) };   // removed from the shared master
  return { found };
}

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { response: notFound, found } = await locate(sb, params.id);
  if (notFound) return notFound;
  if (found.shared) {
    const m = found.shared;
    return json({ supplier: { ...m, name: m.name || m.name_en || m.name_ar, is_active: m.status !== 'inactive', source_table: 'qt_suppliers', read_only: true } });
  }
  const { data, error } = await sb.from('inv_suppliers').select('*').eq('id', params.id).maybeSingle();
  if (error || !data) return json({ error: 'Could not load supplier.' }, 500);
  return json({ supplier: { ...data, source_table: 'inv_suppliers', read_only: false } });
}

export async function PUT(req, { params }) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const sb = getDb();
  const { response: notFound, found } = await locate(sb, params.id);
  if (notFound) return notFound;
  if (found.shared) return json({ error: SHARED_READ_ONLY }, 403);

  const body = await req.json().catch(() => ({}));
  /* Only the fields the body sends change (lib/masterData.js supplierPatch). Writing is_active: false needs the delete
     permission, like DELETE (deactivationRefused). */
  const built = supplierPatch(body);
  if (built.response) return json(built.response.body, built.response.status);
  const refused = deactivationRefused(found.local, built.patch, built.patch.is_active === false && await deactivationAllowed(req, session, body));
  if (refused) return json(refused.body, refused.status);
  if (Object.keys(built.patch).length === 0) return json({ ok: true });
  const { error } = await sb.from('inv_suppliers').update({ ...built.patch, updated_at: new Date().toISOString() }).eq('id', params.id);
  if (error) return json({ error: 'Could not update supplier.' }, 500);
  return json({ ok: true });
}

export async function DELETE(req, { params }) {
  const { response } = await requireDelete(req);
  if (response) return response;
  const sb = getDb();
  const { response: notFound, found } = await locate(sb, params.id);
  if (notFound) return notFound;
  if (found.shared) return json({ error: SHARED_READ_ONLY }, 403);

  const { error } = await sb.from('inv_suppliers').update({ is_active: false, updated_at: new Date().toISOString() }).eq('id', params.id);
  if (error) return json({ error: 'Could not deactivate supplier.' }, 500);
  return json({ ok: true });
}

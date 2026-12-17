'use strict';

/* Warehouse locations (inv_locations). The rules live in lib/masterData.js.
   The route used to write a column named `type`; the column is `location_type`, so Add Location always failed.
   Rows are returned with both names so the page keeps reading `type`. DELETE ?id= deactivates. */

const { getDb } = require('@/lib/db');
const { send, requireDelete, requireAction, deactivationAllowed } = require('@/lib/http');
const { listLocations, createLocation, updateLocation, deactivateLocation } = require('@/lib/masterData');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  return send(await listLocations(getDb(), { warehouseId: new URL(req.url).searchParams.get('warehouse_id') }));
}

export async function POST(req) {
  const { response } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  return send(await createLocation(getDb(), body));
}

export async function PUT(req) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  /* is_active: false through an edit is a deactivation: it needs the delete permission, like DELETE. */
  return send(await updateLocation(getDb(), body, { canDeactivate: await deactivationAllowed(req, session, body) }));
}

export async function DELETE(req) {
  const { response } = await requireDelete(req);
  if (response) return response;
  return send(await deactivateLocation(getDb(), new URL(req.url).searchParams.get('id')));
}

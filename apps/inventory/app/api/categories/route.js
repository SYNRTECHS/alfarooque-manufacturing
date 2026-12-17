'use strict';

/* Categories (inv_categories). The rules live in lib/masterData.js: list, add, edit, deactivate and reactivate.
   The route used to write a column named `type`; inv_categories has no such column, so Add Category always failed.
   GET ?active=true|false narrows the list; DELETE ?id= deactivates (a category in use cannot be hard-deleted). */

const { getDb } = require('@/lib/db');
const { send, requireDelete, requireAction, deactivationAllowed } = require('@/lib/http');
const { listMaster, createMaster, updateMaster, deactivateMaster } = require('@/lib/masterData');

const KIND = 'categories';

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const active = new URL(req.url).searchParams.get('active');
  return send(await listMaster(getDb(), KIND, { active: active === null ? null : active !== 'false' }));
}

export async function POST(req) {
  const { response } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  return send(await createMaster(getDb(), KIND, body));
}

export async function PUT(req) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  /* is_active: false through an edit is a deactivation: it needs the delete permission, like DELETE. */
  return send(await updateMaster(getDb(), KIND, body, { canDeactivate: await deactivationAllowed(req, session, body) }));
}

export async function DELETE(req) {
  const { response } = await requireDelete(req);
  if (response) return response;
  return send(await deactivateMaster(getDb(), KIND, new URL(req.url).searchParams.get('id')));
}

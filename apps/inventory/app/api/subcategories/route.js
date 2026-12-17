'use strict';

/* Subcategories (inv_subcategories). The rules live in lib/masterData.js: list, add, edit, deactivate and reactivate.
   GET ?category_id= and ?active=true|false narrow the list; DELETE ?id= deactivates. */

const { getDb } = require('@/lib/db');
const { send, requireDelete, requireAction, deactivationAllowed } = require('@/lib/http');
const { listMaster, createMaster, updateMaster, deactivateMaster } = require('@/lib/masterData');

const KIND = 'subcategories';

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const params = new URL(req.url).searchParams;
  const active = params.get('active');
  return send(await listMaster(getDb(), KIND, { active: active === null ? null : active !== 'false', categoryId: params.get('category_id') }));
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

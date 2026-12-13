'use strict';

/* Mark one of the signed-in user's notifications read, or remove it. Every statement is limited to the user's own row,
   so another user's notification can be neither changed nor deleted. */

const { getDb } = require('@/lib/db');
const { json, requireSession } = require('@/lib/http');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(req, props) {
  const { id } = await props.params;
  const { response, session } = requireSession(req);
  if (response) return response;
  if (!UUID.test(String(id))) return json({ error: 'Notification not found.' }, 404);

  const body = await req.json().catch(() => ({}));
  const { data, error } = await getDb()
    .from('notifications')
    .update({ is_read: body.is_read !== false })
    .eq('id', id)
    .eq('user_id', session.sub)
    .select()
    .maybeSingle();
  if (error) { console.error('[crm/notifications] update failed:', error.message); return json({ error: 'Could not update notification.' }, 500); }
  if (!data) return json({ error: 'Notification not found.' }, 404);
  return json({ notification: data });
}

export async function DELETE(req, props) {
  const { id } = await props.params;
  const { response, session } = requireSession(req);
  if (response) return response;
  if (!UUID.test(String(id))) return json({ error: 'Notification not found.' }, 404);

  const { error } = await getDb().from('notifications').delete().eq('id', id).eq('user_id', session.sub);
  if (error) { console.error('[crm/notifications] delete failed:', error.message); return json({ error: 'Could not delete notification.' }, 500); }
  return json({ ok: true });
}

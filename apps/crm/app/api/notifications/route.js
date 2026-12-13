'use strict';

/* The signed-in user's notifications for the bell in components/Shell.js. Shared table `notifications`
   (apps-schema-v7.sql), the same route Projects and QuotePro have; CRM's Shell already polled it but CRM had no route,
   so every poll answered 404 and the bell stayed empty. Only the user's own rows are read. */

const { getDb } = require('@/lib/db');
const { json, requireSession } = require('@/lib/http');

export async function GET(req) {
  const { response, session } = requireSession(req);
  if (response) return response;

  const { data, error } = await getDb()
    .from('notifications')
    .select('*')
    .eq('user_id', session.sub)
    .order('created_at', { ascending: false })
    .limit(30);
  if (error) {
    console.error('[crm/notifications] list failed:', error.message);
    return json({ notifications: [], unread: 0 });
  }
  const notifications = data || [];
  return json({ notifications, unread: notifications.filter(n => !n.is_read).length });
}

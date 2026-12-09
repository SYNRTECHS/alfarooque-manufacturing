'use strict';

/* Settings -> Accounting Users & Permissions (see lib/permissionMatrix.js for the model).
   GET               -> users with Accounting access
   GET ?user_id=...  -> that user's module x action matrix (inherited, override, effective) and a version
   PUT {user_id, version, overrides: {moduleId: {view,add,...} | null}} -> saves per-user overrides, audited
   Administrators only. Nobody edits their own row; administrators are always full access and are not editable. */

const { getDb } = require('@/lib/db');
const { json, requireSession } = require('@/lib/http');
const { APP_ID, versionOf, applyOverrides, buildMatrix } = require('@/lib/permissionMatrix');

export const dynamic = 'force-dynamic';

async function gate(req) {
  const { response, session } = await requireSession(req);
  if (response) return { response };
  if (session.role !== 'admin') return { response: json({ error: 'Only an administrator can manage permissions.' }, 403) };
  return { session };
}

async function loadUser(sb, userId) {
  const [{ data: user, error: uErr }, { data: grant, error: gErr }] = await Promise.all([
    sb.from('platform_users').select('id,email,full_name,role,is_active,is_approved').eq('id', userId).maybeSingle(),
    sb.from('app_permissions').select('app_role,module_access').eq('user_id', userId).eq('app_id', APP_ID).maybeSingle(),
  ]);
  if (uErr || gErr) throw new Error('lookup failed');
  return { user, grant };
}

const isAdmin = (user, grant) => user?.role === 'admin' || grant?.app_role === 'admin';

export async function GET(req) {
  const { response, session } = await gate(req);
  if (response) return response;
  const sb = getDb();
  const userId = new URL(req.url).searchParams.get('user_id');
  try {
    if (!userId) {
      const [{ data: users, error: uErr }, { data: grants, error: gErr }] = await Promise.all([
        sb.from('platform_users').select('id,email,full_name,role,is_active,is_approved').order('email', { ascending: true }),
        sb.from('app_permissions').select('user_id,app_role').eq('app_id', APP_ID),
      ]);
      if (uErr || gErr) throw new Error('list failed');
      const byUser = new Map((grants || []).map(g => [g.user_id, g]));
      return json({
        users: (users || []).filter(u => u.role === 'admin' || byUser.has(u.id)).map(u => {
          const g = byUser.get(u.id);
          const admin = isAdmin(u, g);
          return { id: u.id, email: u.email, full_name: u.full_name, active: !!u.is_active && !!u.is_approved,
            role: admin ? 'admin' : g?.app_role || 'readonly', admin, self: u.id === session.sub,
            editable: !admin && u.id !== session.sub };
        }),
      });
    }
    const { user, grant } = await loadUser(sb, userId);
    if (!user) return json({ error: 'User not found.' }, 404);
    const admin = isAdmin(user, grant);
    if (!admin && !grant) return json({ error: 'This user has no access to Accounting. Grant access under Users first.' }, 409);
    const role = admin ? 'admin' : grant.app_role || 'readonly';
    const { data: savedRows, error: rErr } = await sb.from('erp_role_permissions')
      .select('role,module_id,can_view,can_add,can_edit,can_delete,miscellaneous').eq('app_id', APP_ID).eq('role', role);
    if (rErr) throw new Error('role lookup failed');
    const moduleAccess = grant?.module_access || {};
    return json({
      user: { id: user.id, email: user.email, full_name: user.full_name, role, admin, self: user.id === session.sub },
      editable: !admin && user.id !== session.sub,
      read_only_reason: admin ? 'Administrators always have full access.' : user.id === session.sub ? 'You cannot change your own permissions.' : null,
      version: versionOf(moduleAccess),
      modules: buildMatrix({ admin, role, moduleAccess, savedRows: savedRows || [] }),
    });
  } catch (error) {
    console.error('[settings/permissions] read failed:', error && error.message);
    return json({ error: 'Could not load permissions. Please retry.' }, 500);
  }
}

export async function PUT(req) {
  const { response, session } = await gate(req);
  if (response) return response;
  const body = await req.json().catch(() => null);
  if (!body || typeof body.user_id !== 'string') return json({ error: 'user_id is required.' }, 400);
  if (body.user_id === session.sub) return json({ error: 'You cannot change your own permissions.' }, 403);
  const sb = getDb();
  try {
    const { user, grant } = await loadUser(sb, body.user_id);
    if (!user) return json({ error: 'User not found.' }, 404);
    if (isAdmin(user, grant)) return json({ error: 'Administrators always have full access; change their role under Users instead.' }, 409);
    if (!grant) return json({ error: 'This user has no access to Accounting. Grant access under Users first.' }, 409);
    const current = grant.module_access || {};
    if (body.version !== versionOf(current)) return json({ error: 'These permissions were changed by someone else. Reload and try again.', conflict: true }, 409);

    let result;
    try { result = applyOverrides(current, body.overrides); }
    catch (e) { if (e.status === 400) return json({ error: e.message }, 400); throw e; }
    if (!result.changes.length) return json({ ok: true, changed: 0, version: versionOf(current) });

    const { error: upErr } = await sb.from('app_permissions').update({ module_access: result.next, granted_by: session.sub })
      .eq('user_id', body.user_id).eq('app_id', APP_ID);
    if (upErr) throw new Error('update failed');
    const audit = result.changes.map(c => ({ app_id: APP_ID, actor_user_id: session.sub || null, actor_email: session.email || null,
      target_user_id: body.user_id, module_id: c.moduleId, before_value: c.before, after_value: c.after }));
    const { error: aErr } = await sb.from('acc_permission_audit').insert(audit);
    if (aErr) {
      /* No unaudited permission change: put the previous value back and report the failure. */
      await sb.from('app_permissions').update({ module_access: current }).eq('user_id', body.user_id).eq('app_id', APP_ID);
      console.error('[settings/permissions] audit insert failed, change rolled back:', aErr.message);
      return json({ error: 'The change could not be recorded in the audit log, so it was not saved. Please retry.' }, 500);
    }
    return json({ ok: true, changed: result.changes.length, version: versionOf(result.next) });
  } catch (error) {
    console.error('[settings/permissions] save failed:', error && error.message);
    return json({ error: 'Could not save permissions. Please retry.' }, 500);
  }
}

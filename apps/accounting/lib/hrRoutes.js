'use strict';

/* Request handlers for the Human Resources API (app/api/hr/**). Each route file only picks its handler.

     GET    /api/hr/dashboard?from=&to=&branch=&department=          View   hr_dashboard   (salary block needs hr_salary View)
     GET    /api/hr/lookups                                           View on any HR module (units for pickers and filters)
     GET    /api/hr/employees?q=&status=&category=&branch=&department=&section=&location=&job=&sort=&dir=&page=&pageSize=
                                                                      View   hr_employees
     POST   /api/hr/employees                                         Add    hr_employees   (Idempotency-Key header or body)
     GET    /api/hr/employees/export?<same filters>&lang=en|ar        Export hr_employees   (.xlsx, same field rules)
     GET    /api/hr/employees/[id]                                    View   hr_employees
     PATCH  /api/hr/employees/[id]       { ...fields, updated_at }    Edit   hr_employees   (a stale updated_at answers 409)
     POST   /api/hr/employees/[id]/status { status, reason, effective_date }   Delete hr_employees (deactivate, terminate, reactivate)
     GET    /api/hr/employees/[id]/history                            View   hr_employees
     GET    /api/hr/me                                                any signed-in user: only the employee record linked to them
     GET    /api/hr/org/[kind]                                        View   hr_org_structure
     POST   /api/hr/org/[kind]                                        Add    hr_org_structure
     PATCH  /api/hr/org/[kind]/[id]                                   Edit   hr_org_structure; ?action=activate|deactivate needs Delete
     PUT    /api/hr/org/team/[id]/members { members: [...] }          Edit   hr_org_structure (kind must be team)
     GET    /api/hr/documents?employee=&scope=&type=&expiry=&q=&page= View   hr_documents
     POST   /api/hr/documents                                         Add    hr_documents   (metadata)
     PATCH  /api/hr/documents/[id]                                    Edit   hr_documents
     DELETE /api/hr/documents/[id]                                    Delete hr_documents   (archive; nothing is erased)
     GET    /api/hr/documents/[id]/file?inline=1                      View   hr_documents   (identity documents also need ID access)
     POST   /api/hr/documents/[id]/file   multipart: file             Edit   hr_documents (Add: only a document without a file)

   Salary/bank and ID fields follow lib/hrAccess.js. Every answer is JSON (except the file and the export), also on
   failure; database text never reaches the client. */

const access = require('./hrAccess');
const attachments = require('./attachments');

function dependencies(deps) {
  const http = deps.json && deps.currentSession ? null : require('./http');
  return {
    json: deps.json || http.json,
    currentSession: deps.currentSession || http.currentSession,
    permissions: deps.permissions || defaultPermissions,
    getDb: deps.getDb || (() => require('./db').getDb()),
    store: deps.store || require('./hrStore'),
    buildXlsx: deps.buildXlsx || ((...a) => require('./sheets').buildXlsx(...a)),
  };
}

/* The caller's resolved actions on every HR module, through the same shared resolver requireAction() uses. */
async function defaultPermissions(sb, session) {
  const { getEffectivePermission } = require('../../shared/moduleAuthorization');
  const { expandActions } = require('../../shared/permissionRegistry');
  const entries = await Promise.all(access.HR_MODULES.map(async id => {
    const effective = await getEffectivePermission(sb, session, 'accounting', id);
    return [id, expandActions(effective.permission, !!effective.admin)];
  }));
  return Object.fromEntries(entries);
}

const actorOf = session => (session && (session.sub || session.id)) || null;
const idOf = async (context, key = 'id') => ((await (context && context.params)) || {})[key];

async function readBody(req) {
  try {
    const body = await req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch (_) { return {}; }
}

function createHrRoutes(deps = {}) {
  const d = () => dependencies(deps);

  function fail(error) {
    const { json, store } = d();
    if (error instanceof store.HrError) {
      const body = { error: error.message, code: error.code };
      if (error.field) body.field = error.field;
      if (error.fields) body.fields = error.fields;
      return json(body, error.status);
    }
    if (error instanceof attachments.AttachmentError) return json({ error: error.message, code: error.code }, error.status);
    console.error('[accounting/hr] unexpected:', (error && (error.code || error.name)) || 'error');
    return json({ error: 'The request could not be completed. Please try again.', code: 'INTERNAL' }, 500);
  }

  function invalid(errors) {
    const { json } = d();
    const field = Object.keys(errors)[0];
    return json({ error: 'Some fields are not valid.', code: 'VALIDATION', field, fields: errors }, 400);
  }

  /* Session, then the caller's HR permissions; `need` is [module, action] or a list of alternatives. */
  async function guard(req, need) {
    const { json, currentSession, permissions, getDb } = d();
    const current = await currentSession(req);
    if (current.response) return current;
    let perms;
    try { perms = await permissions(getDb(), current.session); } catch (error) {
      console.error('[accounting/hr] permission lookup failed:', (error && (error.code || error.name)) || 'error');
      return { response: json({ error: 'Could not verify your permissions. Please try again.', code: 'UNAVAILABLE' }, 503) };
    }
    const options = Array.isArray(need[0]) ? need : [need];
    if (!options.some(([module, action]) => perms[module] && perms[module][action])) {
      return { response: json({ error: 'You do not have permission for this action.', code: 'FORBIDDEN' }, 403) };
    }
    return { session: current.session, perms, access: access.accessFrom(perms), admin: current.session.role === 'admin' };
  }

  /* ── Dashboard and lookups ──────────────────────────────────────────────────────────────────────────────────── */
  async function dashboardGet(req) {
    const g = await guard(req, ['hr_dashboard', 'view']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const p = new URL(req.url).searchParams;
    const errors = {};
    const q = {};
    for (const key of ['from', 'to']) if (p.get(key)) { if (access.isDate(p.get(key))) q[key] = p.get(key); else errors[key] = 'INVALID_DATE'; }
    for (const key of ['branch', 'department']) if (p.get(key)) { if (access.isUuid(p.get(key))) q[key] = p.get(key); else errors[key] = 'INVALID_REFERENCE'; }
    if (Object.keys(errors).length) return invalid(errors);
    try { return json(access.maskDashboard(await store.dashboard(getDb(), q), g.access)); } catch (error) { return fail(error); }
  }

  async function lookupsGet(req) {
    const g = await guard(req, [['hr_employees', 'view'], ['hr_org_structure', 'view'], ['hr_documents', 'view'], ['hr_dashboard', 'view']]);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    try { return json(await store.lookups(getDb())); } catch (error) { return fail(error); }
  }

  /* ── Employees ──────────────────────────────────────────────────────────────────────────────────────────────── */
  async function employeesGet(req) {
    const g = await guard(req, ['hr_employees', 'view']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const { filters, errors } = access.employeeFilters(new URL(req.url).searchParams);
    if (Object.keys(errors).length) return invalid(errors);
    try {
      const result = await store.listEmployees(getDb(), filters);
      const rows = (result.rows || []).map(r => {
        const masked = access.maskEmployee(r, g.access);
        if (!g.admin) delete masked.platform_user_id;
        return masked;
      });
      return json({ ...result, rows, restricted: { salary: !g.access.salary, ids: !g.access.ids } });
    } catch (error) { return fail(error); }
  }

  async function employeesPost(req) {
    const g = await guard(req, ['hr_employees', 'add']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const body = await readBody(req);
    const { payload, errors } = access.cleanEmployeeInput(body, { access: g.access, creating: true, admin: g.admin });
    if (Object.keys(errors).length) return invalid(errors);
    const key = req.headers && typeof req.headers.get === 'function' ? req.headers.get('idempotency-key') : null;
    if (key && !payload.idempotency_key) payload.idempotency_key = String(key).slice(0, 200);
    try {
      const result = await store.saveEmployee(getDb(), payload, actorOf(g.session));
      return json({ employee: access.maskEmployee(result.employee, g.access), created: result.created, replayed: result.replayed }, result.replayed ? 200 : 201);
    } catch (error) { return fail(error); }
  }

  async function employeeGet(req, context) {
    const g = await guard(req, ['hr_employees', 'view']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    try {
      const sb = getDb();
      const employee = access.maskEmployee(await store.getEmployee(sb, id), g.access);
      /* Only an administrator sees which login an employee is linked to. */
      if (g.admin) employee.platform_user_email = await store.linkedLoginEmail(sb, employee.platform_user_id);
      else delete employee.platform_user_id;
      return json({ employee });
    } catch (error) { return fail(error); }
  }

  async function employeePatch(req, context) {
    const g = await guard(req, ['hr_employees', 'edit']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    const { payload, errors } = access.cleanEmployeeInput(await readBody(req), { access: g.access, creating: false, admin: g.admin });
    if (Object.keys(errors).length) return invalid(errors);
    try {
      const result = await store.saveEmployee(getDb(), { ...payload, id }, actorOf(g.session));
      return json({ employee: access.maskEmployee(result.employee, g.access), changes: result.changes || [] });
    } catch (error) { return fail(error); }
  }

  async function employeeStatusPost(req, context) {
    const g = await guard(req, ['hr_employees', 'delete']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    const body = await readBody(req);
    const errors = {};
    if (!access.ENUMS.status.includes(body.status)) errors.status = 'INVALID_ENUM';
    if (body.effective_date && !access.isDate(body.effective_date)) errors.effective_date = 'INVALID_DATE';
    if (body.reason && String(body.reason).length > 500) errors.reason = 'TOO_LONG';
    if (Object.keys(errors).length) return invalid(errors);
    try {
      const result = await store.setEmployeeStatus(getDb(), id, body.status, body.reason ? String(body.reason).trim() : null, actorOf(g.session), body.effective_date || null);
      return json({ employee: access.maskEmployee(result.employee, g.access), replayed: !!result.replayed });
    } catch (error) { return fail(error); }
  }

  async function employeeHistoryGet(req, context) {
    const g = await guard(req, ['hr_employees', 'view']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    try {
      const { rows, people } = await store.employeeHistory(getDb(), id);
      return json({ history: rows.map(r => access.maskHistoryRow(r, g.access)), people, restricted: { salary: !g.access.salary } });
    } catch (error) { return fail(error); }
  }

  async function employeesExport(req) {
    const g = await guard(req, ['hr_employees', 'export']);
    if (g.response) return g.response;
    const { getDb, store, buildXlsx } = d();
    const params = new URL(req.url).searchParams;
    const { filters, errors } = access.employeeFilters(params);
    if (Object.keys(errors).length) return invalid(errors);
    const lang = params.get('lang') === 'ar' ? 'ar' : 'en';
    try {
      const result = await store.listEmployees(getDb(), { ...filters, page: 1, page_size: 10000, export: 'true' });
      /* Never a silently cut workbook: more rows than one export holds is refused with a clear message. */
      if (result.total != null && Number(result.total) > (result.rows || []).length) {
        return d().json({ error: 'Too many employees for one export. Narrow the filters and export again.', code: 'EXPORT_TOO_LARGE' }, 413);
      }
      const columns = access.exportColumns(g.access, lang);
      const rows = (result.rows || []).map(r => access.exportRow(r, g.access, lang));
      const buffer = await buildXlsx({ sheetName: lang === 'ar' ? 'الموظفون' : 'Employees', columns, rows, rtl: lang === 'ar' });
      const stamp = new Date().toISOString().slice(0, 10);
      return new Response(buffer, { status: 200, headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="employees-${stamp}.xlsx"`,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
        'X-Row-Count': String(rows.length), 'X-Total-Count': String(result.total == null ? rows.length : result.total),
      } });
    } catch (error) { return fail(error); }
  }

  /* Self-service: the record linked to the signed-in login, and nothing else. No HR module permission is needed, and
     no id is taken from the request. Internal HR notes and import data are not shown. */
  async function meGet(req) {
    const { json, currentSession, getDb, store } = d();
    const current = await currentSession(req);
    if (current.response) return current.response;
    const userId = actorOf(current.session);
    if (!userId) return json({ error: 'Not authenticated.' }, 401);
    try {
      const result = await store.employeeByLogin(getDb(), userId);
      const row = result && result.employee ? result.employee : result;
      /* Salary, bank and ID fields follow the caller's own HR permissions here too (no permission: not shown). */
      let perms = {};
      try { perms = await d().permissions(getDb(), current.session); } catch (_) { perms = {}; }
      const own = access.maskEmployee(row, access.accessFrom(perms));
      for (const key of ['notes', 'custom_fields', 'source_snapshot', 'source_system', 'source_record_id', 'idempotency_key', 'created_by', 'updated_by']) delete own[key];
      return json({ employee: own });
    } catch (error) { return fail(error); }
  }

  /* ── Organization ───────────────────────────────────────────────────────────────────────────────────────────── */
  async function orgGet(req, context) {
    const g = await guard(req, ['hr_org_structure', 'view']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const kind = await idOf(context, 'kind');
    if (!access.ORG_KINDS.includes(kind)) return fail(new store.HrError('INVALID_KIND'));
    try { return json({ kind, units: await store.orgUnits(getDb(), kind) }); } catch (error) { return fail(error); }
  }

  async function orgPost(req, context) {
    const g = await guard(req, ['hr_org_structure', 'add']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const kind = await idOf(context, 'kind');
    if (!access.ORG_KINDS.includes(kind)) return fail(new store.HrError('INVALID_KIND'));
    const { payload, errors } = access.cleanOrgInput(kind, await readBody(req));
    if (!payload.name && !errors.name) errors.name = 'REQUIRED';
    if (Object.keys(errors).length) return invalid(errors);
    try {
      const result = await store.saveOrgUnit(getDb(), kind, payload, actorOf(g.session));
      return json(result, 201);
    } catch (error) { return fail(error); }
  }

  async function orgPatch(req, context) {
    const { store } = d();
    const action = new URL(req.url).searchParams.get('action');
    if (action && !['activate', 'deactivate'].includes(action)) return fail(new store.HrError('INVALID_VALUE', 'action'));
    const g = await guard(req, ['hr_org_structure', action ? 'delete' : 'edit']);
    if (g.response) return g.response;
    const { json, getDb } = d();
    const kind = await idOf(context, 'kind');
    const id = await idOf(context);
    if (!access.ORG_KINDS.includes(kind)) return fail(new store.HrError('INVALID_KIND'));
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    const body = await readBody(req);
    let payload;
    if (action) payload = { is_active: action === 'activate', ...(body.updated_at ? { updated_at: String(body.updated_at) } : {}) };
    else {
      const cleaned = access.cleanOrgInput(kind, body);
      if (Object.keys(cleaned.errors).length) return invalid(cleaned.errors);
      payload = cleaned.payload;
    }
    try { return json(await store.saveOrgUnit(getDb(), kind, { ...payload, id }, actorOf(g.session))); } catch (error) { return fail(error); }
  }

  async function teamMembersPut(req, context) {
    const g = await guard(req, ['hr_org_structure', 'edit']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if ((await idOf(context, 'kind')) !== 'team') return fail(new store.HrError('INVALID_KIND'));
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    const body = await readBody(req);
    const members = Array.isArray(body.members) ? body.members : null;
    if (!members || members.length > 500 || !members.every(m => m && access.isUuid(m.employee_id) && (m.role === undefined || ['member', 'lead'].includes(m.role)))) {
      return invalid({ members: 'INVALID_VALUE' });
    }
    try {
      return json(await store.setTeamMembers(getDb(), id, members.map(m => ({ employee_id: m.employee_id, role: m.role || 'member' })), actorOf(g.session)));
    } catch (error) { return fail(error); }
  }

  /* ── Documents ──────────────────────────────────────────────────────────────────────────────────────────────── */
  async function documentsGet(req) {
    const g = await guard(req, ['hr_documents', 'view']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const { filters, errors } = access.documentFilters(new URL(req.url).searchParams);
    if (Object.keys(errors).length) return invalid(errors);
    try {
      const result = await store.listDocuments(getDb(), { ...filters, include_numbers: !!g.access.ids });
      return json({ ...result, rows: (result.rows || []).map(r => access.maskDocument(r, g.access)),
        limits: { max_bytes: attachments.MAX_BYTES, types: attachments.ALLOWED_TYPES } });
    } catch (error) { return fail(error); }
  }

  async function documentsPost(req) {
    const g = await guard(req, ['hr_documents', 'add']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const { payload, errors } = access.cleanDocumentInput(await readBody(req), { creating: true });
    if (Object.keys(errors).length) return invalid(errors);
    if (payload.doc_type && access.ID_DOC_TYPES.includes(payload.doc_type) && !g.access.ids) return fail(new store.HrError('FORBIDDEN'));
    const key = req.headers && typeof req.headers.get === 'function' ? req.headers.get('idempotency-key') : null;
    if (key && !payload.idempotency_key) payload.idempotency_key = String(key).slice(0, 200);
    try {
      const result = await store.saveDocument(getDb(), payload, actorOf(g.session), { identity: !!g.access.ids });
      return json({ document: access.maskDocument(result.document, g.access), replayed: !!result.replayed }, result.replayed ? 200 : 201);
    } catch (error) { return fail(error); }
  }

  async function documentPatch(req, context) {
    const g = await guard(req, ['hr_documents', 'edit']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    const { payload, errors } = access.cleanDocumentInput(await readBody(req), { creating: false });
    if (Object.keys(errors).length) return invalid(errors);
    try {
      const sb = getDb();
      /* Without ID access an identity document cannot be edited at all, and no document can be turned into or out of
         one (either side of the change counts). */
      if (!g.access.ids) {
        const current = await store.getDocument(sb, id);
        if (access.ID_DOC_TYPES.includes(current.doc_type) || (payload.doc_type && access.ID_DOC_TYPES.includes(payload.doc_type))) {
          throw new store.HrError('FORBIDDEN');
        }
      }
      const result = await store.saveDocument(sb, { ...payload, id }, actorOf(g.session), { identity: !!g.access.ids });
      return json({ document: access.maskDocument(result.document, g.access) });
    } catch (error) { return fail(error); }
  }

  async function documentDelete(req, context) {
    const g = await guard(req, ['hr_documents', 'delete']);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    try { return json({ archived: true, ...(await store.archiveDocument(getDb(), id, actorOf(g.session))) }); } catch (error) { return fail(error); }
  }

  async function documentFileGet(req, context) {
    const g = await guard(req, ['hr_documents', 'view']);
    if (g.response) return g.response;
    const { getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    try {
      const { meta, buffer } = await store.fileContent(getDb(), id);
      if (access.ID_DOC_TYPES.includes(meta.doc_type) && !g.access.ids) throw new store.HrError('FORBIDDEN');
      const inline = new URL(req.url).searchParams.get('inline') === '1';
      return new Response(buffer, { status: 200, headers: { ...attachments.downloadHeaders(meta, inline), 'Content-Length': String(buffer.length) } });
    } catch (error) { return fail(error); }
  }

  /* Edit may upload or replace a file; Add (without Edit) may only give a file to a document that has none yet, which
     is how a new document gets its file. */
  async function documentFilePost(req, context) {
    const g = await guard(req, [['hr_documents', 'edit'], ['hr_documents', 'add']]);
    if (g.response) return g.response;
    const { json, getDb, store } = d();
    const id = await idOf(context);
    if (!access.isUuid(id)) return fail(new store.HrError('NOT_FOUND'));
    try {
      if (!/^multipart\/form-data/i.test(req.headers.get('content-type') || '')) throw new attachments.AttachmentError('NO_FILE', 'Send the file as multipart/form-data.');
      const declared = Number(req.headers.get('content-length') || 0);
      if (declared > attachments.MAX_REQUEST_BYTES) throw new attachments.AttachmentError('FILE_TOO_LARGE');
      let form;
      try { form = await req.formData(); } catch (_) { throw new attachments.AttachmentError('INVALID_FILE'); }
      const file = form.get('file');
      if (!file || typeof file === 'string' || typeof file.arrayBuffer !== 'function') throw new attachments.AttachmentError('NO_FILE');
      if (file.size > attachments.MAX_BYTES) throw new attachments.AttachmentError('FILE_TOO_LARGE');
      const buffer = Buffer.from(await file.arrayBuffer());
      const checked = attachments.checkUpload({ name: file.name, type: file.type, buffer });
      const sb = getDb();
      const current = await store.getDocument(sb, id);
      if (access.ID_DOC_TYPES.includes(current.doc_type) && !g.access.ids) throw new store.HrError('FORBIDDEN');
      if (current.sha256 && !g.perms.hr_documents.edit) throw new store.HrError('FORBIDDEN');
      /* The same two rules are checked again by the database under the document's row lock. */
      const result = await store.attachFile(sb, id, checked, buffer, actorOf(g.session), { replace: !!g.perms.hr_documents.edit, identity: !!g.access.ids });
      return json({ document: access.maskDocument(result.document, g.access), replayed: !!result.replayed }, result.replayed ? 200 : 201);
    } catch (error) { return fail(error); }
  }

  return {
    dashboard: { GET: dashboardGet },
    lookups: { GET: lookupsGet },
    employees: { GET: employeesGet, POST: employeesPost },
    employee: { GET: employeeGet, PATCH: employeePatch },
    employeeStatus: { POST: employeeStatusPost },
    employeeHistory: { GET: employeeHistoryGet },
    employeesExport: { GET: employeesExport },
    me: { GET: meGet },
    org: { GET: orgGet, POST: orgPost },
    orgUnit: { PATCH: orgPatch },
    teamMembers: { PUT: teamMembersPut },
    documents: { GET: documentsGet, POST: documentsPost },
    document: { PATCH: documentPatch, DELETE: documentDelete },
    documentFile: { GET: documentFileGet, POST: documentFilePost },
  };
}

module.exports = { createHrRoutes, defaultPermissions };

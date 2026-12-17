'use strict';

/* Human Resources API handlers (lib/hrRoutes.js) with the session, the permissions and the store replaced by fakes, so
   the field rules are proven without a database: what each caller may see, write, export and download. The made-up
   people below are not real employees. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHrRoutes } = require('./hrRoutes');
const store = require('./hrStore');
const hrAccess = require('./hrAccess');

const EMP = '11111111-1111-4111-8111-111111111111';
const DOC = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';
const PDF = Buffer.from('%PDF-1.7\nscan\n%%EOF\n');

const employee = () => ({
  id: EMP, employee_number: 'T-100', full_name: 'Test Example', status: 'active', employment_category: 'employee',
  department_name: 'Production', basic_salary: 7000, currency: 'SAR', bank_name: 'Test Bank', iban: 'SA0380000000608010167519',
  id_type: 'iqama', id_number: '2000000001', id_expiry: '2027-01-01', passport_number: 'P0000001', passport_expiry: '2030-01-01',
  notes: 'internal note', custom_fields: { size: 'L' }, source_snapshot: { raw: 1 }, platform_user_id: USER, idempotency_key: 'k-secret',
});

const NONE = { view: false, add: false, edit: false, delete: false, export: false };
const VIEW = { view: true, add: false, edit: false, delete: false, export: true };
const FULL = { view: true, add: true, edit: true, delete: true, export: true };
const perms = over => ({ hr_dashboard: NONE, hr_employees: NONE, hr_org_structure: NONE, hr_documents: NONE, hr_salary: NONE, hr_settings: NONE, ...over });

function fakeStore(over = {}) {
  const calls = [];
  const s = {
    ERRORS: store.ERRORS, HrError: store.HrError, calls,
    listEmployees: async (sb, filters) => { calls.push(['list', filters]); return { total: 1, page: 1, page_size: 25, rows: [employee()] }; },
    getEmployee: async () => employee(),
    saveEmployee: async (sb, payload, actor) => { calls.push(['save', payload, actor]); return { employee: employee(), created: !payload.id, replayed: false, changes: [] }; },
    setEmployeeStatus: async (...a) => { calls.push(['status', ...a.slice(1)]); return { employee: { ...employee(), status: a[2] }, replayed: false }; },
    employeeHistory: async () => ({ rows: [
      { change_type: 'hire', after: { department_id: 'x', basic_salary: 7000, currency: 'SAR' } },
      { change_type: 'salary', before: { basic_salary: 6000 }, after: { basic_salary: 7000 } },
      { change_type: 'transfer', before: { department_id: 'a' }, after: { department_id: 'b' } }], people: {} }),
    employeeByLogin: async (sb, userId) => { calls.push(['me', userId]); if (userId !== USER) throw new store.HrError('NOT_LINKED'); return employee(); },
    linkedLoginEmail: async () => 'linked@example.invalid',
    dashboard: async () => ({ employees: { total: 3 }, salary: { basis: 'basic_salary_only', by_currency: [{ currency: 'SAR', total: 21000 }] } }),
    lookups: async () => ({ branches: [] }),
    listDocuments: async () => ({ total: 2, rows: [
      { id: DOC, doc_type: 'iqama', title: 'Iqama', number: '2000000001', has_file: true },
      { id: 'c', doc_type: 'contract', title: 'Contract', number: 'C-1', has_file: false }] }),
    getDocument: async () => ({ id: DOC, doc_type: 'iqama' }),
    saveDocument: async (sb, payload) => { calls.push(['saveDocument', payload]); return { document: { id: DOC, doc_type: 'iqama', number: '2000000001', ...payload } }; },
    fileContent: async () => ({ meta: { id: DOC, doc_type: 'iqama', file_name: 'iqama.pdf', content_type: 'application/pdf', byte_size: PDF.length }, buffer: PDF }),
    attachFile: async () => ({ document: { id: DOC, doc_type: 'contract' } }),
    ...over,
  };
  return s;
}

function routes({ grant = perms(), session = { sub: USER, role: 'readonly' }, storeOver, built } = {}) {
  const s = fakeStore(storeOver);
  const r = createHrRoutes({
    json: (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } }),
    currentSession: async () => (session ? { session } : { response: new Response(JSON.stringify({ error: 'Not authenticated.' }), { status: 401 }) }),
    permissions: async () => grant,
    getDb: () => ({}),
    store: s,
    buildXlsx: async args => { if (built) built.push(args); return Buffer.from('xlsx'); },
  });
  return { r, s };
}

const req = (url, { method = 'GET', body, headers = {} } = {}) => new Request(`https://accounting.test${url}`, {
  method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
});
const ctx = params => ({ params: Promise.resolve(params) });
const read = async res => ({ status: res.status, body: await res.json() });

test('no HR permission: every HR route answers 403 JSON, unauthenticated 401', async () => {
  const { r } = routes();
  for (const [handler, url, c] of [
    [r.dashboard.GET, '/api/hr/dashboard'], [r.lookups.GET, '/api/hr/lookups'], [r.employees.GET, '/api/hr/employees'],
    [r.employee.GET, `/api/hr/employees/${EMP}`, { id: EMP }], [r.employeeHistory.GET, `/api/hr/employees/${EMP}/history`, { id: EMP }],
    [r.employeesExport.GET, '/api/hr/employees/export'], [r.org.GET, '/api/hr/org/branch', { kind: 'branch' }],
    [r.documents.GET, '/api/hr/documents'], [r.documentFile.GET, `/api/hr/documents/${DOC}/file`, { id: DOC }],
  ]) {
    const { status, body } = await read(await handler(req(url), ctx(c || {})));
    assert.deepEqual([status, body.code], [403, 'FORBIDDEN'], url);
  }
  const anon = routes({ session: null });
  assert.equal((await anon.r.employees.GET(req('/api/hr/employees'))).status, 401);
});

test('employee view without salary access: salary, bank and ID fields are absent, not blanked', async () => {
  const { r } = routes({ grant: perms({ hr_employees: VIEW }) });
  const { status, body } = await read(await r.employee.GET(req(`/api/hr/employees/${EMP}`), ctx({ id: EMP })));
  assert.equal(status, 200);
  for (const f of [...hrAccess.SALARY_FIELDS, ...hrAccess.ID_FIELDS, 'idempotency_key', 'platform_user_id']) assert.equal(f in body.employee, false, f);
  assert.deepEqual(body.employee.restricted, { salary: true, ids: true });
  assert.equal(body.employee.full_name, 'Test Example');
  const list = await read(await r.employees.GET(req('/api/hr/employees?status=all')));
  assert.equal('basic_salary' in list.body.rows[0] || 'iban' in list.body.rows[0] || 'id_number' in list.body.rows[0], false);
  assert.deepEqual(list.body.restricted, { salary: true, ids: true });
});

test('Edit on employees opens ID fields; View on salary opens salary, bank and IDs', async () => {
  const editor = routes({ grant: perms({ hr_employees: FULL }) });
  const e1 = (await read(await editor.r.employee.GET(req(`/api/hr/employees/${EMP}`), ctx({ id: EMP })))).body.employee;
  assert.deepEqual([e1.id_number, 'basic_salary' in e1, 'iban' in e1], ['2000000001', false, false]);
  const payroll = routes({ grant: perms({ hr_employees: VIEW, hr_salary: VIEW }) });
  const e2 = (await read(await payroll.r.employee.GET(req(`/api/hr/employees/${EMP}`), ctx({ id: EMP })))).body.employee;
  assert.deepEqual([e2.basic_salary, e2.iban, e2.id_number, e2.restricted], [7000, 'SA0380000000608010167519', '2000000001', { salary: false, ids: false }]);
  /* An administrator also sees which login is linked. */
  const admin = routes({ grant: perms({ hr_employees: FULL, hr_salary: FULL }), session: { sub: USER, role: 'admin' } });
  assert.equal((await read(await admin.r.employee.GET(req(`/api/hr/employees/${EMP}`), ctx({ id: EMP })))).body.employee.platform_user_email, 'linked@example.invalid');
});

test('writes: salary fields are dropped without Edit on salary, logins are linked only by an administrator', async () => {
  const body = { full_name: 'Test New', basic_salary: 9999, iban: 'SA0380000000608010167519', bank_name: 'X', platform_user_email: 'someone@example.invalid', status: 'active' };
  const { r, s } = routes({ grant: perms({ hr_employees: FULL, hr_salary: VIEW }) });
  const created = await r.employees.POST(req('/api/hr/employees', { method: 'POST', body, headers: { 'idempotency-key': 'form-abc-123456' } }));
  assert.equal(created.status, 201);
  const [, payload] = s.calls.find(c => c[0] === 'save');
  assert.deepEqual(Object.keys(payload).sort(), ['full_name', 'idempotency_key', 'status']);
  assert.equal(payload.idempotency_key, 'form-abc-123456');

  const salaryEditor = routes({ grant: perms({ hr_employees: FULL, hr_salary: FULL }) });
  await salaryEditor.r.employee.PATCH(req(`/api/hr/employees/${EMP}`, { method: 'PATCH', body: { ...body, status: 'terminated' } }), ctx({ id: EMP }));
  const [, patch] = salaryEditor.s.calls.find(c => c[0] === 'save');
  assert.deepEqual([patch.id, patch.basic_salary, patch.iban, 'status' in patch, 'platform_user_email' in patch], [EMP, 9999, 'SA0380000000608010167519', false, false],
    'status changes only through the status action; a non-admin cannot link a login');

  const admin = routes({ grant: perms({ hr_employees: FULL }), session: { sub: USER, role: 'admin' } });
  await admin.r.employee.PATCH(req(`/api/hr/employees/${EMP}`, { method: 'PATCH', body: { platform_user_email: 'Someone@Example.Invalid' } }), ctx({ id: EMP }));
  assert.equal(admin.s.calls.find(c => c[0] === 'save')[1].platform_user_email, 'someone@example.invalid');

  const viewer = routes({ grant: perms({ hr_employees: VIEW }) });
  assert.equal((await viewer.r.employees.POST(req('/api/hr/employees', { method: 'POST', body }))).status, 403);
  assert.equal((await viewer.r.employee.PATCH(req(`/api/hr/employees/${EMP}`, { method: 'PATCH', body }), ctx({ id: EMP }))).status, 403);
});

test('invalid input is refused before the database with the field named', async () => {
  const { r, s } = routes({ grant: perms({ hr_employees: FULL, hr_salary: FULL }) });
  const bad = await read(await r.employees.POST(req('/api/hr/employees', { method: 'POST', body: { full_name: 'Test', hire_date: '2026-02-30', gender: 'x', branch_id: 'nope', basic_salary: -5 } })));
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.body.fields, { hire_date: 'INVALID_DATE', gender: 'INVALID_ENUM', branch_id: 'INVALID_REFERENCE', basic_salary: 'INVALID_VALUE' });
  assert.equal((await read(await r.employees.POST(req('/api/hr/employees', { method: 'POST', body: { full_name: '  ' } })))).body.fields.full_name, 'REQUIRED');
  assert.equal((await read(await r.employees.GET(req('/api/hr/employees?status=everyone')))).body.fields.status, 'INVALID_ENUM');
  assert.equal(s.calls.filter(c => c[0] === 'save' || c[0] === 'list').length, 0);
});

test('database errors become fixed messages; unknown ones never leak database text', async () => {
  const { r } = routes({ grant: perms({ hr_employees: FULL }), storeOver: {
    saveEmployee: async () => { throw store.fromDb({ message: 'HR:DUPLICATE_NUMBER:employee_number' }); },
    getEmployee: async () => { throw store.fromDb({ message: 'relation "hr_employees" does not exist', code: '42P01' }); },
  } });
  const dup = await read(await r.employees.POST(req('/api/hr/employees', { method: 'POST', body: { full_name: 'Test' } })));
  assert.deepEqual([dup.status, dup.body.code, dup.body.field], [409, 'DUPLICATE_NUMBER', 'employee_number']);
  const original = console.error; console.error = () => {};
  try {
    const broken = await read(await r.employee.GET(req(`/api/hr/employees/${EMP}`), ctx({ id: EMP })));
    assert.equal(broken.status, 500);
    assert.doesNotMatch(JSON.stringify(broken.body), /hr_employees|relation|42P01/);
  } finally { console.error = original; }
});

test('status changes need Delete on employees and pass reason and date through', async () => {
  const editor = routes({ grant: perms({ hr_employees: { ...FULL, delete: false } }) });
  assert.equal((await editor.r.employeeStatus.POST(req(`/api/hr/employees/${EMP}/status`, { method: 'POST', body: { status: 'inactive' } }), ctx({ id: EMP }))).status, 403);
  const { r, s } = routes({ grant: perms({ hr_employees: FULL }) });
  assert.equal((await read(await r.employeeStatus.POST(req(`/api/hr/employees/${EMP}/status`, { method: 'POST', body: { status: 'fired' } }), ctx({ id: EMP })))).body.fields.status, 'INVALID_ENUM');
  const done = await read(await r.employeeStatus.POST(req(`/api/hr/employees/${EMP}/status`, { method: 'POST', body: { status: 'terminated', reason: ' Resigned ', effective_date: '2026-11-30' } }), ctx({ id: EMP })));
  assert.equal(done.status, 200);
  assert.deepEqual(s.calls.find(c => c[0] === 'status').slice(1), [EMP, 'terminated', 'Resigned', USER, '2026-11-30']);
  assert.equal('basic_salary' in done.body.employee, false);
});

test('history hides salary amounts without salary access; dashboard drops its salary block', async () => {
  const { r } = routes({ grant: perms({ hr_employees: VIEW, hr_dashboard: VIEW }) });
  const h = (await read(await r.employeeHistory.GET(req(`/api/hr/employees/${EMP}/history`), ctx({ id: EMP })))).body.history;
  assert.deepEqual(h[0].after, { department_id: 'x' }, 'the hire row loses salary and currency');
  assert.deepEqual([h[1].before, h[1].after, h[1].restricted], [null, null, true]);
  assert.deepEqual(h[2].after, { department_id: 'b' });
  const dash = (await read(await r.dashboard.GET(req('/api/hr/dashboard')))).body;
  assert.deepEqual([dash.salary, dash.restricted.salary, dash.employees.total], [null, true, 3]);
  assert.equal((await read(await r.dashboard.GET(req('/api/hr/dashboard?from=2026-13-01')))).body.fields.from, 'INVALID_DATE');
  const payroll = routes({ grant: perms({ hr_dashboard: VIEW, hr_salary: VIEW }) });
  assert.equal((await read(await payroll.r.dashboard.GET(req('/api/hr/dashboard')))).body.salary.by_currency[0].total, 21000);
});

test('export needs Export on employees and carries salary and ID columns only for callers who may see them', async () => {
  const noExport = routes({ grant: perms({ hr_employees: { ...VIEW, export: false } }) });
  assert.equal((await noExport.r.employeesExport.GET(req('/api/hr/employees/export'))).status, 403);

  const built = [];
  const { r, s } = routes({ grant: perms({ hr_employees: VIEW }), built });
  const res = await r.employeesExport.GET(req('/api/hr/employees/export?status=all&lang=ar'));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /spreadsheetml/);
  assert.deepEqual(s.calls.find(c => c[0] === 'list')[1], { status: 'all', page: 1, page_size: 10000, export: 'true' });
  const keys = built[0].columns.map(c => c.key);
  for (const f of ['basic_salary', 'iban', 'bank_name', 'id_number', 'passport_number']) assert.equal(keys.includes(f), false, f);
  assert.equal(built[0].rtl, true);
  assert.equal(built[0].columns[0].header, 'الرقم الوظيفي');
  assert.equal(JSON.stringify(built[0].rows).includes('2000000001') || JSON.stringify(built[0].rows).includes('7000'), false);

  const builtFull = [];
  const full = routes({ grant: perms({ hr_employees: VIEW, hr_salary: VIEW }), built: builtFull });
  await full.r.employeesExport.GET(req('/api/hr/employees/export'));
  assert.deepEqual([builtFull[0].rows[0].basic_salary, builtFull[0].rows[0].iban, builtFull[0].rows[0].id_number], [7000, 'SA0380000000608010167519', '2000000001']);
});

test('/api/hr/me returns only the record linked to the signed-in login, without HR-internal fields', async () => {
  const { r, s } = routes({ grant: perms() });
  const { status, body } = await read(await r.me.GET(req('/api/hr/me?id=' + EMP)));
  assert.equal(status, 200);
  assert.deepEqual(s.calls.find(c => c[0] === 'me'), ['me', USER], 'looked up by the session, never by a request id');
  for (const f of ['notes', 'custom_fields', 'source_snapshot', 'idempotency_key']) assert.equal(f in body.employee, false, f);
  assert.equal(body.employee.full_name, 'Test Example');
  const other = routes({ grant: perms(), session: { sub: '44444444-4444-4444-8444-444444444444', role: 'readonly' } });
  const missing = await read(await other.r.me.GET(req('/api/hr/me')));
  assert.deepEqual([missing.status, missing.body.code], [404, 'NOT_LINKED']);
});

test('documents: identity numbers and files need ID access; other documents do not', async () => {
  const { r } = routes({ grant: perms({ hr_documents: FULL }) });
  const rows = (await read(await r.documents.GET(req('/api/hr/documents')))).body.rows;
  assert.deepEqual([('number' in rows[0]), rows[0].file_restricted, rows[1].number, rows[1].file_restricted], [false, true, 'C-1', false]);
  const file = await r.documentFile.GET(req(`/api/hr/documents/${DOC}/file`), ctx({ id: DOC }));
  assert.equal(file.status, 403);
  const { r: r2, s: s2 } = routes({ grant: perms({ hr_documents: FULL }) });
  const blocked = await r2.document.PATCH(req(`/api/hr/documents/${DOC}`, { method: 'PATCH', body: { number: '9999999999', title: 'Iqama (renewed)' } }), ctx({ id: DOC }));
  assert.equal(blocked.status, 403, 'an identity document cannot be edited without ID access (Codex hr-1 item 2)');
  assert.equal(s2.calls.some(c => c[0] === 'saveDocument'), false);
  const retype = await r2.document.PATCH(req(`/api/hr/documents/${DOC}`, { method: 'PATCH', body: { doc_type: 'other' } }), ctx({ id: DOC }));
  assert.equal(retype.status, 403, 'nor turned into another type');
  const created = await r2.documents.POST(req('/api/hr/documents', { method: 'POST', body: { title: 'Passport', doc_type: 'passport' } }));
  assert.equal(created.status, 403, 'nor created');

  const allowed = routes({ grant: perms({ hr_documents: VIEW, hr_employees: FULL }) });
  const ok = await allowed.r.documentFile.GET(req(`/api/hr/documents/${DOC}/file?inline=1`), ctx({ id: DOC }));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('content-disposition').startsWith('attachment;'), true, 'a PDF is always a download');
  assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.compare(Buffer.from(await ok.arrayBuffer()), PDF), 0);
});

test('organization: deactivation needs Delete, members only for teams, unknown kinds refused', async () => {
  const editor = routes({ grant: perms({ hr_org_structure: { ...FULL, delete: false } }), storeOver: { saveOrgUnit: async (sb, kind, payload) => ({ kind, unit: payload }) } });
  const id = '55555555-5555-4555-8555-555555555555';
  assert.equal((await editor.r.orgUnit.PATCH(req(`/api/hr/org/department/${id}?action=deactivate`, { method: 'PATCH', body: {} }), ctx({ kind: 'department', id }))).status, 403);
  const renamed = await read(await editor.r.orgUnit.PATCH(req(`/api/hr/org/department/${id}`, { method: 'PATCH', body: { name: 'Ops', is_active: false } }), ctx({ kind: 'department', id })));
  assert.deepEqual(renamed.body.unit, { name: 'Ops', id }, 'is_active is not editable through a plain edit');
  assert.equal((await editor.r.org.GET(req('/api/hr/org/planet'), ctx({ kind: 'planet' }))).status, 400);
  const members = await read(await editor.r.teamMembers.PUT(req(`/api/hr/org/branch/${id}/members`, { method: 'PUT', body: { members: [] } }), ctx({ kind: 'branch', id })));
  assert.deepEqual([members.status, members.body.code], [400, 'INVALID_KIND']);
});

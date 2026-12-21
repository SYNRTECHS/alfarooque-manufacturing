'use strict';

/* Human Resources core (supabase/hr-schema-v01-core.sql) against a real, disposable, in-process Postgres (PGlite).
   Nothing here touches the shared Supabase project. Every person in these tests is made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { PGlite, read } = require('./nativeDbTestkit');

const skip = PGlite ? false : 'PGlite is not installed';
const ACTOR = '00000000-0000-4000-8000-0000000000aa';
const LOGIN = '00000000-0000-4000-8000-0000000000ab';
const MISSING = '00000000-0000-4000-8000-00000000dead';

async function hrDb() {
  const db = new PGlite();
  /* Minimal stand-in for the shared identity table the migration links to, and the three Supabase API roles. */
  await db.exec(`create table platform_users (id uuid primary key default gen_random_uuid(), email text unique);
                 create role anon; create role authenticated; create role service_role;`);
  await db.query('insert into platform_users (id, email) values ($1, $2), ($3, $4)', [ACTOR, 'hr.admin@example.invalid', LOGIN, 'staff.login@example.invalid']);
  const sql = read('hr-schema-v01-core.sql');
  await db.exec(sql);
  await db.exec(sql);   // re-runnable
  return db;
}

const call = async (db, fn, ...args) => {
  const sql = `select ${fn}(${args.map((a, i) => `$${i + 1}${a !== null && typeof a === 'object' ? '::jsonb' : ''}`).join(', ')}) as r`;
  return (await db.query(sql, args.map(a => (a !== null && typeof a === 'object' ? JSON.stringify(a) : a)))).rows[0].r;
};
const rejects = (promise, code) => assert.rejects(promise, error => { assert.match(String(error.message), new RegExp(`HR:${code}`)); return true; });
const count = async (db, sql, params) => Number((await db.query(sql, params)).rows[0].n);
const unit = async (db, kind, payload) => (await call(db, 'hr_save_org_unit', kind, payload, ACTOR)).unit;
const save = (db, payload) => call(db, 'hr_save_employee', payload, ACTOR);
/* The company's business date is Riyadh's (hr_today), never the server's UTC date. */
const today = async db => (await db.query("select to_char((now() at time zone 'Asia/Riyadh')::date, 'YYYY-MM-DD') d")).rows[0].d;
const plusDays = (iso, days) => { const d = new Date(`${iso}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };

async function org(db) {
  const branch = await unit(db, 'branch', { name: 'Riyadh Plant', name_ar: 'مصنع الرياض', code: 'RUH' });
  const branch2 = await unit(db, 'branch', { name: 'Jeddah Office', code: 'JED' });
  const dept = await unit(db, 'department', { name: 'Production', name_ar: 'الإنتاج', code: 'PROD', branch_id: branch.id });
  const dept2 = await unit(db, 'department', { name: 'Finance', code: 'FIN', branch_id: branch2.id });
  const section = await unit(db, 'section', { name: 'Welding', code: 'WELD', department_id: dept.id });
  const section2 = await unit(db, 'section', { name: 'Payables', department_id: dept2.id });
  const job = await unit(db, 'job_title', { name: 'Welder', code: 'J-WELD' });
  const job2 = await unit(db, 'job_title', { name: 'Supervisor', code: 'J-SUP' });
  const location = await unit(db, 'work_location', { name: 'Hall A' });
  return { branch, branch2, dept, dept2, section, section2, job, job2, location };
}

test('create and update an employee: names resolved, history and audit written, unchanged saves write nothing', { skip }, async () => {
  const db = await hrDb();
  const o = await org(db);
  const created = await save(db, {
    full_name: '  Test   Person One ', full_name_ar: 'شخص تجريبي', employee_number: 'T-001', gender: 'male', nationality: 'Testland',
    id_type: 'iqama', id_number: '2000000001', id_expiry: '2027-03-01', email: 'Person.One@Example.Invalid', iban: 'sa03 8000 0000 6080 1016 7519',
    department_id: o.dept.id, section_id: o.section.id, job_title_id: o.job.id, work_location_id: o.location.id,
    hire_date: '2026-02-01', basic_salary: '4500.50', bank_name: 'Test Bank', custom_fields: { shoe_size: 42 }, idempotency_key: 'create-one-abcdef',
  });
  assert.deepEqual([created.created, created.replayed, created.changes], [true, false, ['hire']]);
  const e = created.employee;
  assert.equal(e.full_name, 'Test Person One', 'spaces normalized');
  assert.equal(e.branch_id, o.branch.id, 'the department filled in its branch');
  assert.deepEqual([e.branch_name, e.department_name, e.section_name, e.job_title_name, e.work_location_name], ['Riyadh Plant', 'Production', 'Welding', 'Welder', 'Hall A']);
  assert.deepEqual([e.email, e.iban, e.currency, e.status, e.employment_category, Number(e.basic_salary)], ['person.one@example.invalid', 'SA0380000000608010167519', 'SAR', 'active', 'employee', 4500.5]);
  assert.equal('idempotency_key' in e, false, 'the idempotency key is never returned');
  const hire = (await db.query('select change_type, effective_date::text d, after from hr_employee_history where employee_id = $1', [e.id])).rows;
  assert.deepEqual(hire.map(h => [h.change_type, h.d, h.after.department_id]), [['hire', '2026-02-01', o.dept.id]]);
  assert.equal(await count(db, "select count(*) n from hr_audit where table_name = 'hr_employees' and record_id = $1 and action = 'create' and actor = $2", [e.id, ACTOR]), 1);

  /* Transfer, job change and salary change in one save, with an effective date and a reason. */
  const updated = await save(db, { id: e.id, updated_at: e.updated_at, department_id: o.dept2.id, section_id: o.section2.id, branch_id: o.branch2.id,
    job_title_id: o.job2.id, basic_salary: 5200, effective_date: '2026-11-01', change_reason: 'Annual review' });
  assert.deepEqual(updated.changes, ['transfer', 'job_change', 'salary']);
  assert.deepEqual([updated.employee.department_name, updated.employee.job_title_name, Number(updated.employee.basic_salary)], ['Finance', 'Supervisor', 5200]);
  assert.equal(updated.employee.iban, 'SA0380000000608010167519', 'fields missing from the payload are kept');
  const rows = (await db.query("select change_type, effective_date::text d, before, after, reason, actor from hr_employee_history where employee_id = $1 and change_type <> 'hire' order by change_type", [e.id])).rows;
  assert.deepEqual(rows.map(r => r.change_type), ['job_change', 'salary', 'transfer']);
  const salary = rows.find(r => r.change_type === 'salary');
  assert.deepEqual([Number(salary.before.basic_salary), Number(salary.after.basic_salary), salary.d, salary.reason, salary.actor], [4500.5, 5200, '2026-11-01', 'Annual review', ACTOR]);
  assert.deepEqual([rows[2].before.department_id, rows[2].after.department_id], [o.dept.id, o.dept2.id]);
  const audit = (await db.query("select before, after from hr_audit where record_id = $1 and action = 'update'", [e.id])).rows;
  assert.equal(audit.length, 1);
  assert.deepEqual([Number(audit[0].before.basic_salary), Number(audit[0].after.basic_salary)], [4500.5, 5200]);

  /* The same values again: no write, no history, no audit; a stale updated_at is refused. */
  const historyBefore = await count(db, 'select count(*) n from hr_employee_history');
  const same = await save(db, { id: e.id, job_title_id: o.job2.id, basic_salary: '5200.00' });
  assert.deepEqual(same.changes, []);
  assert.equal(same.employee.updated_at, updated.employee.updated_at);
  assert.equal(await count(db, 'select count(*) n from hr_employee_history'), historyBefore);
  assert.equal(await count(db, "select count(*) n from hr_audit where record_id = $1 and action = 'update'", [e.id]), 1);
  await rejects(save(db, { id: e.id, updated_at: e.updated_at, phone: '0500000000' }), 'STALE');

  /* An employee number is generated when none is given; numbers are unique regardless of case. */
  const auto = await save(db, { full_name: 'Test Person Two' });
  assert.match(auto.employee.employee_number, /^EMP-\d{5}$/);
  await rejects(save(db, { full_name: 'Test Person Three', employee_number: 't-001' }), 'DUPLICATE_NUMBER:employee_number');
  await rejects(save(db, { id: auto.employee.id, employee_number: '' }), 'NUMBER_REQUIRED');
});

test('enums, references and impossible values are refused with a field-specific code', { skip }, async () => {
  const db = await hrDb();
  const o = await org(db);
  const base = { full_name: 'Test Refused' };
  for (const [payload, code] of [
    [{ full_name: '   ' }, 'NAME_REQUIRED:full_name'],
    [{ ...base, gender: 'x' }, 'INVALID_ENUM:gender'],
    [{ ...base, status: 'retired' }, 'INVALID_ENUM:status'],
    [{ ...base, employment_category: 'contractor' }, 'INVALID_ENUM:employment_category'],
    [{ ...base, marital_status: 'complicated' }, 'INVALID_ENUM:marital_status'],
    [{ ...base, id_type: 'driving_license' }, 'INVALID_ENUM:id_type'],
    [{ ...base, contract_type: 'forever' }, 'INVALID_ENUM:contract_type'],
    [{ ...base, iban: 'NOT-AN-IBAN' }, 'INVALID_IBAN:iban'],
    [{ ...base, email: 'nobody' }, 'INVALID_EMAIL:email'],
    [{ ...base, basic_salary: -1 }, 'INVALID_VALUE:basic_salary'],
    [{ ...base, currency: 'riyal' }, 'INVALID_VALUE:currency'],
    [{ ...base, hire_date: '2026-05-01', contract_end: '2026-04-01' }, 'INVALID_DATES:contract_end'],
    [{ ...base, hire_date: 'not a date' }, 'INVALID_VALUE'],
    [{ ...base, branch_id: MISSING }, 'INVALID_REFERENCE:branch_id'],
    [{ ...base, department_id: MISSING }, 'INVALID_REFERENCE:department_id'],
    [{ ...base, job_title_id: MISSING }, 'INVALID_REFERENCE:job_title_id'],
    [{ ...base, manager_id: MISSING }, 'INVALID_REFERENCE:manager_id'],
    [{ ...base, platform_user_id: MISSING }, 'INVALID_REFERENCE:platform_user_id'],
    [{ ...base, department_id: o.dept.id, section_id: o.section2.id }, 'SECTION_DEPARTMENT_MISMATCH:section_id'],
    [{ ...base, section_id: o.section.id }, 'SECTION_DEPARTMENT_MISMATCH:section_id'],
    [{ ...base, branch_id: o.branch2.id, department_id: o.dept.id }, 'DEPARTMENT_BRANCH_MISMATCH:department_id'],
    [{ ...base, action: 'delete' }, 'DELETE_NOT_ALLOWED'],
  ]) await rejects(save(db, payload), code);
  assert.equal(await count(db, 'select count(*) n from hr_employees'), 0, 'nothing refused was written');
  assert.equal(await count(db, 'select count(*) n from hr_audit where table_name = $1', ['hr_employees']), 0);

  /* An inactive unit cannot be newly assigned, but a record keeping its old (now inactive) unit can still be saved. */
  const kept = (await save(db, { full_name: 'Test Keeper', job_title_id: o.job.id })).employee;
  await call(db, 'hr_set_employee_status', kept.id, 'inactive', null, ACTOR, null);   // frees the job title
  await unit(db, 'job_title', { id: o.job.id, is_active: false });
  await rejects(save(db, { full_name: 'Test New', job_title_id: o.job.id }), 'INACTIVE_REFERENCE:job_title_id');
  assert.deepEqual((await save(db, { id: kept.id, phone: '0500000001' })).changes, []);
  assert.equal((await save(db, { id: kept.id, phone: '0500000001' })).employee.phone, '0500000001');

  /* Managers: not oneself, not a loop. */
  const boss = (await save(db, { full_name: 'Test Boss' })).employee;
  const staff = (await save(db, { full_name: 'Test Staff', manager_id: boss.id })).employee;
  assert.equal(staff.manager_name, 'Test Boss');
  await rejects(save(db, { id: boss.id, manager_id: boss.id }), 'MANAGER_SELF:manager_id');
  await rejects(save(db, { id: boss.id, manager_id: staff.id }), 'MANAGER_CYCLE:manager_id');

  /* One employee record per login; status changes only through the status function; rows are never deleted. */
  await save(db, { id: staff.id, platform_user_id: LOGIN });
  await rejects(save(db, { id: boss.id, platform_user_id: LOGIN }), 'DUPLICATE_LOGIN:platform_user_id');
  await rejects(save(db, { id: boss.id, status: 'terminated' }), 'STATUS_VIA_ACTION');
  await rejects(db.query('delete from hr_employees where id = $1', [boss.id]), 'DELETE_NOT_ALLOWED');
  assert.equal(await count(db, 'select count(*) n from hr_employees where id = $1', [boss.id]), 1);
});

test('status changes are validated, written to history and audit, and repeat safely', { skip }, async () => {
  const db = await hrDb();
  const e = (await save(db, { full_name: 'Test Leaver', hire_date: '2025-01-15' })).employee;
  await rejects(call(db, 'hr_set_employee_status', e.id, 'gone', null, ACTOR, null), 'INVALID_ENUM:status');
  await rejects(call(db, 'hr_set_employee_status', e.id, 'terminated', '  ', ACTOR, null), 'REASON_REQUIRED:reason');
  await rejects(call(db, 'hr_set_employee_status', e.id, 'terminated', 'Resigned', ACTOR, '2024-12-31'), 'INVALID_DATES:effective_date');
  await rejects(call(db, 'hr_set_employee_status', MISSING, 'inactive', null, ACTOR, null), 'NOT_FOUND');

  const done = await call(db, 'hr_set_employee_status', e.id, 'terminated', 'Resigned', ACTOR, '2026-10-31');
  assert.deepEqual([done.replayed, done.employee.status, done.employee.termination_date, done.employee.termination_reason], [false, 'terminated', '2026-10-31', 'Resigned']);
  const again = await call(db, 'hr_set_employee_status', e.id, 'terminated', 'Resigned', ACTOR, '2026-10-31');
  assert.equal(again.replayed, true);
  const history = (await db.query("select effective_date::text d, before, after, reason from hr_employee_history where employee_id = $1 and change_type = 'status'", [e.id])).rows;
  assert.equal(history.length, 1, 'a repeated status change writes nothing');
  assert.deepEqual([history[0].d, history[0].before.status, history[0].after.status, history[0].after.termination_date, history[0].reason], ['2026-10-31', 'active', 'terminated', '2026-10-31', 'Resigned']);
  assert.equal(await count(db, "select count(*) n from hr_audit where record_id = $1 and action = 'status' and actor = $2", [e.id, ACTOR]), 1);

  const back = await call(db, 'hr_set_employee_status', e.id, 'active', 'Rehired', ACTOR, null);
  assert.deepEqual([back.employee.status, back.employee.termination_date, back.employee.termination_reason], ['active', null, null]);
  assert.equal(await count(db, "select count(*) n from hr_employee_history where employee_id = $1 and change_type = 'status'", [e.id]), 2);
});

test('creates are idempotent by key; a source record imported again is never overwritten (Codex hr-1 item 4)', { skip }, async () => {
  const db = await hrDb();
  const payload = { full_name: 'Test Twice', idempotency_key: 'form-session-123456' };
  const first = await save(db, payload);
  const second = await save(db, { ...payload, full_name: 'Test Twice (double click)' });
  assert.deepEqual([first.created, second.created, second.replayed, second.employee.id, second.employee.full_name], [true, false, true, first.employee.id, 'Test Twice']);
  assert.equal(await count(db, 'select count(*) n from hr_employees'), 1);
  assert.equal(await count(db, "select count(*) n from hr_audit where action = 'create'"), 1);

  const imported = { full_name: 'Test Imported', source_system: 'smartlife_hr', source_record_id: '77', source_snapshot: { raw: true } };
  const a = await save(db, imported);
  const b = await save(db, { ...imported, phone: '0500000002' });
  assert.deepEqual([b.created, b.source_exists, b.employee.id, b.employee.phone ?? null], [false, true, a.employee.id, null]);
  assert.equal(a.employee.source_snapshot, undefined, 'the import snapshot never leaves the database');
  assert.equal(await count(db, "select count(*) n from hr_employees where source_system = 'smartlife_hr'"), 1);
  /* A former employee may be created as terminated, with the date and reason the source gave. */
  const former = await save(db, { full_name: 'Test Former', status: 'terminated', termination_date: '2024-06-30', termination_reason: 'Contract ended' });
  assert.deepEqual([former.employee.status, former.employee.termination_date], ['terminated', '2024-06-30']);
  assert.equal((await save(db, { id: former.employee.id, termination_date: '2020-01-01' })).employee.termination_date, '2024-06-30', 'not editable through save');
});

test('organization units: codes unique, sections need a department, deactivation refused while in use, team members', { skip }, async () => {
  const db = await hrDb();
  const o = await org(db);
  await rejects(call(db, 'hr_save_org_unit', 'branch', { name: 'Other', code: 'ruh' }, ACTOR), 'DUPLICATE_CODE:code');
  await rejects(call(db, 'hr_save_org_unit', 'section', { name: 'Orphan' }, ACTOR), 'PARENT_REQUIRED:department_id');
  await rejects(call(db, 'hr_save_org_unit', 'department', { name: 'Ghost', branch_id: MISSING }, ACTOR), 'INVALID_REFERENCE:branch_id');
  await rejects(call(db, 'hr_save_org_unit', 'galaxy', { name: 'Nope' }, ACTOR), 'INVALID_KIND');
  await rejects(call(db, 'hr_save_org_unit', 'branch', { name: '' }, ACTOR), 'NAME_REQUIRED');

  const e = (await save(db, { full_name: 'Test Member', department_id: o.dept.id })).employee;
  await rejects(call(db, 'hr_save_org_unit', 'department', { id: o.dept.id, is_active: false }, ACTOR), 'UNIT_IN_USE');
  await rejects(call(db, 'hr_save_org_unit', 'branch', { id: o.branch.id, is_active: false }, ACTOR), 'UNIT_IN_USE');
  const loc = await call(db, 'hr_save_org_unit', 'work_location', { id: o.location.id, is_active: false }, ACTOR);
  assert.equal(loc.unit.is_active, false);
  assert.equal(await count(db, "select count(*) n from hr_audit where table_name = 'hr_work_locations' and action = 'deactivate'"), 1);
  const unchanged = await call(db, 'hr_save_org_unit', 'work_location', { id: o.location.id, is_active: false }, ACTOR);
  assert.equal(unchanged.changed, false);
  assert.equal(await count(db, "select count(*) n from hr_audit where table_name = 'hr_work_locations'"), 2, 'create + deactivate only');

  const team = await unit(db, 'team', { name: 'Night Shift', department_id: o.dept.id });
  const other = (await save(db, { full_name: 'Test Lead' })).employee;
  await rejects(call(db, 'hr_set_team_members', team.id, [{ employee_id: e.id, role: 'lead' }, { employee_id: other.id, role: 'lead' }], ACTOR), 'ONE_LEAD');
  await rejects(call(db, 'hr_set_team_members', team.id, [{ employee_id: MISSING }], ACTOR), 'INVALID_REFERENCE:employee_id');
  const set = await call(db, 'hr_set_team_members', team.id, [{ employee_id: e.id }, { employee_id: other.id, role: 'lead' }], ACTOR);
  assert.equal(set.changed, true);
  const teams = await call(db, 'hr_org_units', 'team');
  assert.deepEqual(teams[0].members.map(m => [m.full_name, m.role]), [['Test Lead', 'lead'], ['Test Member', 'member']]);
  assert.equal((await call(db, 'hr_set_team_members', team.id, [{ employee_id: other.id, role: 'lead' }, { employee_id: e.id }], ACTOR)).changed, false);
  assert.equal(await count(db, "select count(*) n from hr_audit where action = 'members'"), 1);
  const depts = await call(db, 'hr_org_units', 'department');
  assert.deepEqual(depts.map(d => [d.name, d.parent_name, Number(d.active_employees)]), [['Finance', 'Jeddah Office', 0], ['Production', 'Riyadh Plant', 1]]);
});

test('documents: metadata, file stored and hashed by the database, list filters, archive unlinks a photo', { skip }, async () => {
  const db = await hrDb();
  const d0 = await today(db);
  const e = (await save(db, { full_name: 'Test Holder' })).employee;
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  await rejects(call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'tattoo', title: 'X' }, ACTOR), 'INVALID_ENUM:doc_type');
  await rejects(call(db, 'hr_save_document', { employee_id: MISSING, doc_type: 'iqama', title: 'Iqama' }, ACTOR, true), 'INVALID_REFERENCE:employee_id');
  await rejects(call(db, 'hr_save_document', { doc_type: 'other', title: 'X', issue_date: '2026-05-01', expiry_date: '2026-01-01' }, ACTOR), 'INVALID_DATES:expiry_date');

  const iqama = (await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'iqama', title: 'Iqama', number: '2000000009', expiry_date: plusDays(d0, 20), idempotency_key: 'doc-key-123456' }, ACTOR, true)).document;
  assert.equal((await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'iqama', title: 'Iqama', idempotency_key: 'doc-key-123456' }, ACTOR, true)).replayed, true);
  const photo = (await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'photo', title: 'Photo' }, ACTOR)).document;
  await call(db, 'hr_save_document', { doc_type: 'company_registration', title: 'Commercial registration', expiry_date: plusDays(d0, 75) }, ACTOR);
  await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'medical', title: 'Old medical', expiry_date: plusDays(d0, -3) }, ACTOR);

  await rejects(call(db, 'hr_document_attach', photo.id, 'face.png', 'image/png', '', ACTOR), 'FILE_EMPTY');
  await rejects(call(db, 'hr_document_attach', photo.id, 'face.exe', 'application/x-msdownload', PNG.toString('base64'), ACTOR), 'FILE_TYPE_NOT_ALLOWED');
  const attached = await call(db, 'hr_document_attach', photo.id, 'face.png', 'image/png', PNG.toString('base64'), ACTOR);
  assert.deepEqual([attached.replayed, attached.document.has_file, attached.document.bytes, attached.document.sha256],
    [false, true, PNG.length, crypto.createHash('sha256').update(PNG).digest('hex')]);
  assert.equal('content' in attached.document, false);
  assert.equal((await call(db, 'hr_document_attach', photo.id, 'face.png', 'image/png', PNG.toString('base64'), ACTOR)).replayed, true);
  const content = await call(db, 'hr_document_content', photo.id);
  assert.equal(Buffer.compare(Buffer.from(content.content_base64, 'base64'), PNG), 0);
  assert.equal(await call(db, 'hr_document_content', iqama.id), null, 'no file, no content');

  /* A photo must be an image document of the same employee. */
  await rejects(save(db, { id: e.id, photo_document_id: iqama.id }), 'INVALID_REFERENCE:photo_document_id');
  assert.equal((await save(db, { id: e.id, photo_document_id: photo.id })).employee.photo_document_id, photo.id);

  const list = async f => call(db, 'hr_document_list', f);
  assert.equal((await list({})).total, 4);
  assert.deepEqual((await list({ expiry: '30' })).rows.map(r => r.title), ['Iqama']);
  assert.deepEqual((await list({ expiry: '90' })).rows.map(r => r.title), ['Iqama', 'Commercial registration']);
  assert.deepEqual((await list({ expiry: 'expired' })).rows.map(r => [r.title, r.days_to_expiry]), [['Old medical', -3]]);
  assert.deepEqual((await list({ scope: 'company' })).rows.map(r => r.title), ['Commercial registration']);
  assert.equal((await list({ employee_id: e.id })).total, 3);
  assert.deepEqual((await list({ q: 'test hold' })).rows.length, 3);

  const archived = await call(db, 'hr_document_delete', photo.id, ACTOR);
  assert.equal(archived.replayed, false);
  assert.equal((await call(db, 'hr_employee_get', e.id)).photo_document_id, null, 'the photo link is cleared');
  assert.equal(await call(db, 'hr_document_content', photo.id), null);
  assert.equal((await list({})).total, 3);
  assert.equal(await count(db, 'select count(*) n from hr_employee_documents'), 4, 'archived, not deleted');
  assert.equal(await count(db, "select count(*) n from hr_audit where table_name = 'hr_employee_documents' and action in ('create', 'file_upload', 'archive')"), 6);
});

test('employee list: filters, search, sort and paging over the real rows', { skip }, async () => {
  const db = await hrDb();
  const o = await org(db);
  for (const [name, extra] of [['Test Alpha', { department_id: o.dept.id }], ['Test Bravo', { department_id: o.dept2.id, employment_category: 'volunteer' }],
    ['Test Charlie', { department_id: o.dept.id, email: 'charlie@example.invalid' }], ['Test Delta', {}]]) await save(db, { full_name: name, ...extra });
  const d = (await save(db, { full_name: 'Test Echo' })).employee;
  await call(db, 'hr_set_employee_status', d.id, 'inactive', null, ACTOR, null);
  const list = f => call(db, 'hr_employee_list', f);
  assert.deepEqual((await list({})).rows.map(r => r.full_name), ['Test Alpha', 'Test Bravo', 'Test Charlie', 'Test Delta']);
  assert.deepEqual((await list({ status: 'not_active' })).rows.map(r => r.full_name), ['Test Echo']);
  assert.equal((await list({ status: 'all' })).total, 5);
  assert.deepEqual((await list({ category: 'volunteer' })).rows.map(r => r.full_name), ['Test Bravo']);
  assert.deepEqual((await list({ department_id: o.dept.id, dir: 'desc' })).rows.map(r => r.full_name), ['Test Charlie', 'Test Alpha']);
  assert.deepEqual((await list({ branch_id: o.branch2.id })).rows.map(r => r.department_name), ['Finance']);
  assert.deepEqual((await list({ q: 'CHARLIE@' })).rows.map(r => r.full_name), ['Test Charlie']);
  assert.deepEqual((await list({ q: '%' })).rows, [], 'search text is literal');
  const page2 = await list({ page: 2, page_size: 3 });
  assert.deepEqual([page2.total, page2.rows.map(r => r.full_name)], [4, ['Test Delta']]);
  assert.equal('notes' in page2.rows[0] || 'custom_fields' in page2.rows[0], false, 'list rows leave out notes and custom fields');
  await rejects(list({ status: 'everyone' }), 'INVALID_ENUM:status');
  await rejects(list({ branch_id: 'not-a-uuid' }), 'INVALID_VALUE');
});

test('dashboard numbers equal the seeded rows', { skip }, async () => {
  const db = await hrDb();
  const o = await org(db);
  const d0 = await today(db);
  const year = d0.slice(0, 4);
  const seed = [
    { full_name: 'Test A', gender: 'male', nationality: 'Testland', department_id: o.dept.id, basic_salary: 4000, hire_date: `${year}-01-10`, contract_end: plusDays(d0, 10), id_expiry: plusDays(d0, 45) },
    { full_name: 'Test B', gender: 'female', nationality: 'Testland', department_id: o.dept.id, basic_salary: 6000, hire_date: '2019-03-01', contract_end: plusDays(d0, 50), passport_expiry: plusDays(d0, -1) },
    { full_name: 'Test C', gender: 'male', nationality: 'Otherland', department_id: o.dept2.id, basic_salary: 3000, hire_date: `${year}-02-01`, contract_end: plusDays(d0, 100) },
    { full_name: 'Test D', gender: 'female', nationality: 'Otherland', employment_category: 'volunteer', hire_date: '2020-05-05' },
    { full_name: 'Test E', gender: 'male', nationality: 'Testland', department_id: o.dept.id, basic_salary: 9000, currency: 'USD', contract_end: plusDays(d0, -5) },
  ];
  const ids = [];
  for (const p of seed) ids.push((await save(db, p)).employee.id);
  await call(db, 'hr_set_employee_status', ids[2], 'terminated', 'Contract ended', ACTOR, d0);   // Test C leaves today
  await call(db, 'hr_save_document', { employee_id: ids[0], doc_type: 'visa', title: 'Visa', expiry_date: plusDays(d0, 25) }, ACTOR, true);
  await call(db, 'hr_save_document', { employee_id: ids[2], doc_type: 'visa', title: 'Visa', expiry_date: plusDays(d0, 25) }, ACTOR, true);   // terminated: not counted
  await call(db, 'hr_save_document', { doc_type: 'license', title: 'Trade licence', expiry_date: plusDays(d0, 80) }, ACTOR);
  await unit(db, 'team', { name: 'Team One' });

  const dash = await call(db, 'hr_dashboard', null, null, null, null);
  assert.deepEqual([dash.from, dash.to], [`${year}-01-01`, d0]);
  assert.deepEqual(dash.employees, { total: 5, active: 4, inactive: 0, terminated: 1 });
  assert.deepEqual(dash.active_by_category, { employee: 3, volunteer: 1 });
  assert.equal(dash.new_hires, 2, 'A and C were hired this year');
  assert.equal(dash.leavers, 1);
  assert.deepEqual(dash.org, { branches: 2, departments: 2, sections: 2, job_titles: 2, work_locations: 1, teams: 1 });
  assert.deepEqual(dash.per_department.map(r => [r.name, r.count]), [['Production', 3], [null, 1]]);
  assert.deepEqual(dash.per_branch.map(r => [r.name, r.count]), [['Riyadh Plant', 3], [null, 1]]);
  assert.deepEqual(dash.gender.map(r => [r.gender, r.count]), [['female', 2], ['male', 2]], 'ties in name order');
  assert.deepEqual(dash.nationality.map(r => [r.nationality, r.count]), [['Testland', 3], ['Otherland', 1]]);
  assert.equal(dash.salary.basis, 'basic_salary_only');
  assert.equal(dash.salary.employees_without_salary, 1);
  assert.deepEqual(dash.salary.by_currency.map(s => [s.currency, s.employees, Number(s.total), Number(s.average), Number(s.max), Number(s.min)]),
    [['SAR', 2, 10000, 5000, 6000, 4000], ['USD', 1, 9000, 9000, 9000, 9000]]);
  assert.deepEqual(dash.expiring.contracts, { expired: 1, d30: 1, d60: 2, d90: 2 });
  assert.deepEqual(dash.expiring.documents, { expired: 0, d30: 1, d60: 1, d90: 2 });
  assert.deepEqual(dash.expiring.id_documents, { expired: 0, d30: 0, d60: 1, d90: 1 });
  assert.deepEqual(dash.expiring.passports, { expired: 1, d30: 0, d60: 0, d90: 0 });

  const filtered = await call(db, 'hr_dashboard', `${year}-01-01`, d0, null, o.dept2.id);
  assert.deepEqual([filtered.employees.total, filtered.employees.active, filtered.new_hires, filtered.leavers], [1, 0, 1, 1]);
  assert.deepEqual(filtered.expiring.documents, { expired: 0, d30: 0, d60: 0, d90: 0 }, 'company documents are not counted under a department filter');
  await rejects(call(db, 'hr_dashboard', '2026-12-31', '2026-01-01', null, null), 'INVALID_DATES:to');
});

test('access: RLS on with no policies, nothing for anon/authenticated/PUBLIC, only the service role executes', { skip }, async () => {
  const db = await hrDb();
  const tables = ['hr_branches', 'hr_departments', 'hr_sections', 'hr_job_titles', 'hr_work_locations', 'hr_teams', 'hr_team_members',
    'hr_employees', 'hr_employee_documents', 'hr_employee_history', 'hr_audit'];
  const rls = (await db.query('select relname, relrowsecurity from pg_class where relname = any ($1::text[]) and relkind = $2 order by 1', [tables, 'r'])).rows;
  assert.equal(rls.length, tables.length);
  for (const r of rls) assert.equal(r.relrowsecurity, true, r.relname);
  assert.equal(await count(db, 'select count(*) n from pg_policies where tablename = any ($1::text[])', [tables]), 0);
  for (const t of tables) {
    for (const role of ['anon', 'authenticated']) {
      for (const priv of ['select', 'insert', 'update', 'delete']) assert.equal((await db.query(`select has_table_privilege($1, $2, $3) ok`, [role, `public.${t}`, priv])).rows[0].ok, false, `${role} ${priv} ${t}`);
    }
  }
  const sp = async (t, priv) => (await db.query('select has_table_privilege($1, $2, $3) ok', ['service_role', `public.${t}`, priv])).rows[0].ok;
  assert.deepEqual([await sp('hr_employees', 'select'), await sp('hr_employees', 'update'), await sp('hr_employees', 'delete')], [true, true, false]);
  assert.deepEqual([await sp('hr_audit', 'insert'), await sp('hr_audit', 'update'), await sp('hr_audit', 'delete')], [true, false, false]);
  assert.deepEqual([await sp('hr_employee_history', 'update'), await sp('hr_team_members', 'delete')], [false, true]);

  const fns = (await db.query(`select p.proname, has_function_privilege('anon', p.oid, 'execute') a, has_function_privilege('authenticated', p.oid, 'execute') u,
                                      has_function_privilege('service_role', p.oid, 'execute') s, p.prosecdef secdef,
                                      exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.grantee = 0) public_exec,
                                      array_to_string(p.proconfig, ',') config
                                 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                                where n.nspname = 'public' and p.proname like 'hr\\_%' order by 1`)).rows;
  assert.equal(fns.length, 18, 'every function exists once (no overload left behind)');
  for (const f of fns) {
    assert.deepEqual([f.proname, f.a, f.u, f.public_exec, f.secdef, f.config], [f.proname, false, false, false, false, 'search_path=public']);
    assert.equal(f.s, f.proname !== 'hr_refuse_employee_delete', f.proname);
  }
});

test('Codex hr-1: file rights under lock, reactivation and moves refused while inconsistent, no future status, leavers kept, number search gated', { skip }, async () => {
  const db = await hrDb();
  const o = await org(db);
  const e = (await save(db, { full_name: 'Test Mover', branch_id: o.branch.id, department_id: o.dept.id, section_id: o.section.id, hire_date: '2025-01-01' })).employee;

  /* a department with active employees does not move to another branch; a section does not move department */
  await rejects(call(db, 'hr_save_org_unit', 'department', { id: o.dept.id, branch_id: o.branch2.id }, ACTOR), 'UNIT_IN_USE');
  await rejects(call(db, 'hr_save_org_unit', 'section', { id: o.section.id, department_id: o.dept2.id }, ACTOR), 'UNIT_IN_USE');

  /* no future-dated status change; reactivation only into active units */
  await rejects(call(db, 'hr_set_employee_status', e.id, 'inactive', null, ACTOR, plusDays(await today(db), 5)), 'INVALID_DATES:effective_date');
  await call(db, 'hr_set_employee_status', e.id, 'terminated', 'Contract ended', ACTOR, '2026-03-15');
  await db.query('update hr_sections set is_active = false where id = $1', [o.section.id]);
  await rejects(call(db, 'hr_set_employee_status', e.id, 'active', 'Rehired', ACTOR, null), 'INACTIVE_REFERENCE');
  await db.query('update hr_sections set is_active = true where id = $1', [o.section.id]);
  await call(db, 'hr_set_employee_status', e.id, 'active', 'Rehired', ACTOR, null);
  const march = await call(db, 'hr_dashboard', '2026-03-01', '2026-03-31', null, null);
  assert.equal(march.leavers, 1, 'a leaver of March stays counted after the person returned');

  /* files: replacing needs the replace right and an identity document needs identity access, under the row lock */
  const doc = (await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'contract', title: 'Contract', number: 'C-77' }, ACTOR)).document;
  const one = Buffer.from('%PDF-1.4 one').toString('base64'), two = Buffer.from('%PDF-1.4 two').toString('base64');
  await call(db, 'hr_document_attach', doc.id, 'c.pdf', 'application/pdf', one, ACTOR, false, false);
  await rejects(call(db, 'hr_document_attach', doc.id, 'c.pdf', 'application/pdf', two, ACTOR, false, false), 'FORBIDDEN');
  await call(db, 'hr_document_attach', doc.id, 'c.pdf', 'application/pdf', two, ACTOR, true, false);
  const iqama = (await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'iqama', title: 'Iqama', number: '2000000009' }, ACTOR, true)).document;
  await rejects(call(db, 'hr_document_attach', iqama.id, 'i.pdf', 'application/pdf', one, ACTOR, true, false), 'FORBIDDEN');

  /* searching by number only for callers with identity access */
  const hidden = await call(db, 'hr_document_list', { q: '2000000009' });
  const shown = await call(db, 'hr_document_list', { q: '2000000009', include_numbers: true });
  assert.deepEqual([(hidden.rows || []).length, (shown.rows || []).length], [0, 1]);

  /* the table refuses file content without its size and checksum */
  await assert.rejects(db.query("update hr_employee_documents set content = '\\x00ff'::bytea, file_name = 'x.pdf', mime_type = 'application/pdf', bytes = null, sha256 = null where id = $1", [doc.id]));
});


test('Codex hr-2: identity documents are created, edited or re-typed only with identity access, checked by the database', { skip }, async () => {
  const db = await hrDb();
  const e = (await save(db, { full_name: 'Test Docs' })).employee;
  await rejects(call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'passport', title: 'Passport' }, ACTOR), 'FORBIDDEN');
  const plain = (await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'contract', title: 'Contract', number: 'C-1' }, ACTOR)).document;
  await rejects(call(db, 'hr_save_document', { id: plain.id, doc_type: 'iqama' }, ACTOR), 'FORBIDDEN');
  const iq = (await call(db, 'hr_save_document', { employee_id: e.id, doc_type: 'iqama', title: 'Iqama', number: '2000000011' }, ACTOR, true)).document;
  await rejects(call(db, 'hr_save_document', { id: iq.id, doc_type: 'other' }, ACTOR), 'FORBIDDEN');
  await rejects(call(db, 'hr_save_document', { id: iq.id, title: 'Iqama renewed' }, ACTOR), 'FORBIDDEN');
  assert.equal((await call(db, 'hr_save_document', { id: iq.id, title: 'Iqama renewed' }, ACTOR, true)).document.title, 'Iqama renewed');
  /* an ordinary document number stays searchable for everyone */
  assert.equal(((await call(db, 'hr_document_list', { q: 'C-1' })).rows || []).length, 1);
});

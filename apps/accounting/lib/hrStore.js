'use strict';

/* Database side of Human Resources (supabase/hr-schema-v01-core.sql). Server-only: takes the service-role client.
   Every write goes through one database function, so validation, history and audit happen in the same transaction.
   Database errors never reach the client: 'HR:<CODE>[:field]' becomes an HrError with a fixed message, anything else
   is logged here and answered with a generic message. */

const ERRORS = {
  NOT_FOUND: [404, 'Not found.'],
  NOT_LINKED: [404, 'Your login is not linked to an employee record. Ask HR to link it.'],
  NAME_REQUIRED: [400, 'A name is required.'],
  NUMBER_REQUIRED: [400, 'An employee number is required.'],
  INVALID_VALUE: [400, 'A value is not valid. Check the highlighted field.'],
  INVALID_ENUM: [400, 'A choice is not one of the allowed options.'],
  INVALID_EMAIL: [400, 'The email address is not valid.'],
  INVALID_IBAN: [400, 'The IBAN is not valid (two letters, two digits, then 10 to 30 letters or digits).'],
  INVALID_DATES: [400, 'The dates are not in a possible order.'],
  INVALID_REFERENCE: [400, 'A selected record does not exist.'],
  INACTIVE_REFERENCE: [400, 'A selected unit or manager is inactive. Choose an active one.'],
  DEPARTMENT_BRANCH_MISMATCH: [400, 'The department belongs to another branch.'],
  SECTION_DEPARTMENT_MISMATCH: [400, 'The section belongs to another department (or no department is selected).'],
  MANAGER_SELF: [400, 'An employee cannot be their own manager.'],
  MANAGER_CYCLE: [400, 'This manager reports (directly or indirectly) to the employee.'],
  DUPLICATE_NUMBER: [409, 'Another employee already has this employee number.'],
  DUPLICATE_LOGIN: [409, 'This login is already linked to another employee.'],
  DUPLICATE_CODE: [409, 'Another unit already uses this code.'],
  DUPLICATE_SOURCE: [409, 'This source record is already imported.'],
  DUPLICATE: [409, 'This record already exists.'],
  STALE: [409, 'Someone else changed this record. Reload it and apply your change again.'],
  STATUS_VIA_ACTION: [400, 'Change the status with the status action, not the form.'],
  REASON_REQUIRED: [400, 'A reason is required to terminate an employee.'],
  DELETE_NOT_ALLOWED: [405, 'Employees are never deleted. Set them inactive or terminated instead.'],
  UNIT_IN_USE: [409, 'Active employees or active units still belong to this unit. Move them first.'],
  PARENT_REQUIRED: [400, 'Choose the department this section belongs to.'],
  INVALID_KIND: [400, 'Unknown organization unit type.'],
  ONE_LEAD: [400, 'A team can have one lead only.'],
  DUPLICATE_MEMBER: [400, 'An employee is listed twice.'],
  PHOTO_IN_USE: [409, 'This document is an employee photo; it must stay an image of that employee.'],
  INVALID_FILE_NAME: [400, 'The file name is not usable. Rename the file and try again.'],
  FILE_TYPE_NOT_ALLOWED: [415, 'This file type cannot be attached. Allowed: PDF, PNG, JPEG, WEBP, XLSX, DOCX, CSV and plain text.'],
  INVALID_FILE: [400, 'The file could not be read.'],
  FILE_EMPTY: [400, 'The file is empty.'],
  FILE_TOO_LARGE: [413, 'The file is larger than 4 MB. Attach a smaller file.'],
  FORBIDDEN: [403, 'You do not have permission for this action.'],
  VALIDATION: [400, 'Some fields are not valid.'],
};

class HrError extends Error {
  constructor(code, field, extra) {
    const hit = ERRORS[code];
    super((hit && hit[1]) || 'The request could not be completed.');
    this.code = code;
    this.status = (hit && hit[0]) || 500;
    if (field) this.field = field;
    if (extra) Object.assign(this, extra);
  }
}

function fromDb(error) {
  /* Our codes come only from our own functions (SQLSTATE P0001); other database text may quote submitted personal data,
     so it is never mapped and never logged: the log keeps the SQLSTATE only. */
  const match = error && (!error.code || error.code === 'P0001') ? /^HR:([A-Z_]+)(?::([a-z_]+))?$/.exec(String(error.message)) : null;
  if (match && ERRORS[match[1]]) return new HrError(match[1], match[2]);
  console.error('[accounting/hr] database error:', (error && error.code) || 'unknown');
  const failure = new HrError('FAILED');
  failure.message = 'The request could not be completed. Nothing was changed.';
  return failure;
}

async function rpc(sb, fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw fromDb(error);
  return data;
}

/* ── Employees ────────────────────────────────────────────────────────────────────────────────────────────────── */
const listEmployees = (sb, filters) => rpc(sb, 'hr_employee_list', { p_filters: filters || {} });

async function getEmployee(sb, id) {
  const row = await rpc(sb, 'hr_employee_get', { p_id: id });
  if (!row) throw new HrError('NOT_FOUND');
  return row;
}

/* The login linked to an employee, resolved from an email by an administrator. Nothing is created. */
async function platformUserIdByEmail(sb, email) {
  if (!email) return null;
  const { data, error } = await sb.from('platform_users').select('id').eq('email', String(email).toLowerCase()).maybeSingle();
  if (error) throw fromDb(error);
  if (!data) throw new HrError('INVALID_REFERENCE', 'platform_user_email');
  return data.id;
}

async function linkedLoginEmail(sb, platformUserId) {
  if (!platformUserId) return null;
  const { data, error } = await sb.from('platform_users').select('email').eq('id', platformUserId).maybeSingle();
  if (error) { console.error('[accounting/hr] login lookup:', error.code || 'error'); return null; }
  return (data && data.email) || null;
}

async function saveEmployee(sb, payload, actor) {
  const body = { ...payload };
  if (Object.prototype.hasOwnProperty.call(body, 'platform_user_email')) {
    body.platform_user_id = await platformUserIdByEmail(sb, body.platform_user_email);
    delete body.platform_user_email;
  }
  return rpc(sb, 'hr_save_employee', { p_payload: body, p_actor: actor || null });
}

const setEmployeeStatus = (sb, id, status, reason, actor, effectiveDate) => rpc(sb, 'hr_set_employee_status',
  { p_id: id, p_status: status, p_reason: reason || null, p_actor: actor || null, p_effective_date: effectiveDate || null });

/* History, newest first, with the names of the managers it mentions (units are resolved by the page from lookups). */
async function employeeHistory(sb, id) {
  await getEmployee(sb, id);
  const { data, error } = await sb.from('hr_employee_history').select('id,change_type,effective_date,before,after,actor,reason,created_at')
    .eq('employee_id', id).order('created_at', { ascending: false }).limit(500);
  if (error) throw fromDb(error);
  const rows = data || [];
  const managerIds = [...new Set(rows.flatMap(r => [r.before && r.before.manager_id, r.after && r.after.manager_id]).filter(Boolean))];
  const actorIds = [...new Set(rows.map(r => r.actor).filter(Boolean))];
  const people = {};
  if (managerIds.length) {
    const { data: managers, error: mErr } = await sb.from('hr_employees').select('id,full_name,full_name_ar,employee_number').in('id', managerIds);
    if (mErr) throw fromDb(mErr);
    for (const m of managers || []) people[m.id] = { full_name: m.full_name, full_name_ar: m.full_name_ar, employee_number: m.employee_number };
  }
  const actors = {};
  if (actorIds.length) {
    const { data: users, error: uErr } = await sb.from('platform_users').select('id,full_name,email').in('id', actorIds);
    if (uErr) console.error('[accounting/hr] actor lookup:', uErr.code || 'error');
    for (const u of users || []) actors[u.id] = (u.full_name && u.full_name.trim()) || u.email || null;
  }
  return { rows: rows.map(({ actor, ...r }) => ({ ...r, actor_name: actors[actor] || null })), people };
}

async function employeeByLogin(sb, platformUserId) {
  const { data, error } = await sb.from('hr_employees').select('id').eq('platform_user_id', platformUserId).maybeSingle();
  if (error) throw fromDb(error);
  if (!data) throw new HrError('NOT_LINKED');
  const employee = await getEmployee(sb, data.id);
  /* The link is checked again on the record returned: a link moved in between never hands over someone else's record. */
  const row = employee && (employee.employee || employee);
  if (!row || row.platform_user_id !== platformUserId) throw new HrError('NOT_LINKED');
  return employee;
}

/* ── Organization ─────────────────────────────────────────────────────────────────────────────────────────────── */
const orgUnits = (sb, kind) => rpc(sb, 'hr_org_units', { p_kind: kind });
const lookups = sb => rpc(sb, 'hr_lookups', {});
const saveOrgUnit = (sb, kind, payload, actor) => rpc(sb, 'hr_save_org_unit', { p_kind: kind, p_payload: payload, p_actor: actor || null });
const setTeamMembers = (sb, teamId, members, actor) => rpc(sb, 'hr_set_team_members', { p_team_id: teamId, p_members: members, p_actor: actor || null });

/* ── Documents ────────────────────────────────────────────────────────────────────────────────────────────────── */
const listDocuments = (sb, filters) => rpc(sb, 'hr_document_list', { p_filters: filters || {} });
/* rights.identity: the caller may handle identity documents (checked again by the database under the row lock). */
const saveDocument = (sb, payload, actor, rights) => rpc(sb, 'hr_save_document', { p_payload: payload, p_actor: actor || null, p_allow_identity: !!(rights && rights.identity) });
const archiveDocument = (sb, id, actor) => rpc(sb, 'hr_document_delete', { p_id: id, p_actor: actor || null });

async function getDocument(sb, id) {
  const { data, error } = await sb.from('hr_employee_documents')
    .select('id,employee_id,doc_type,title,number,issue_date,expiry_date,note,file_name,mime_type,bytes,sha256,updated_at,deleted_at').eq('id', id).maybeSingle();
  if (error) throw fromDb(error);
  if (!data || data.deleted_at) throw new HrError('NOT_FOUND');
  return data;
}

async function attachFile(sb, id, file, buffer, actor, rights) {
  const data = await rpc(sb, 'hr_document_attach', { p_id: id, p_allow_replace: !!(rights && rights.replace), p_allow_identity: !!(rights && rights.identity), p_file_name: file.file_name, p_content_type: file.content_type,
    p_content_base64: Buffer.from(buffer).toString('base64'), p_actor: actor || null });
  /* The database hashes what it stored; a different hash would mean the bytes changed on the way. */
  if (!data || !data.document || data.document.sha256 !== file.sha256) {
    console.error('[accounting/hr] stored hash differs from the uploaded file');
    const failure = new HrError('FAILED');
    failure.message = 'The file could not be verified after saving. Upload it again.';
    throw failure;
  }
  return data;
}

async function fileContent(sb, id) {
  const data = await rpc(sb, 'hr_document_content', { p_id: id });
  if (!data || !data.content_base64) throw new HrError('NOT_FOUND');
  const buffer = Buffer.from(data.content_base64, 'base64');
  if (buffer.length !== Number(data.byte_size)) {
    console.error('[accounting/hr] stored size differs from the bytes read');
    const failure = new HrError('FAILED');
    failure.message = 'The file could not be read.';
    throw failure;
  }
  return { meta: { id: data.id, doc_type: data.doc_type, file_name: data.file_name, content_type: data.content_type, byte_size: data.byte_size }, buffer };
}

/* ── Dashboard ────────────────────────────────────────────────────────────────────────────────────────────────── */
const dashboard = (sb, { from, to, branch, department }) => rpc(sb, 'hr_dashboard',
  { p_from: from || null, p_to: to || null, p_branch: branch || null, p_department: department || null });

module.exports = {
  ERRORS, HrError, fromDb,
  listEmployees, getEmployee, saveEmployee, setEmployeeStatus, employeeHistory, employeeByLogin, linkedLoginEmail, platformUserIdByEmail,
  orgUnits, lookups, saveOrgUnit, setTeamMembers,
  listDocuments, saveDocument, archiveDocument, getDocument, attachFile, fileContent,
  dashboard,
};

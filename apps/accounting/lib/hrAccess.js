'use strict';

/* Human Resources: who may see which employee fields, and what a request may write. Pure (no database, no request), so
   the same rules serve the API routes, the Excel export and the tests.

   Field groups
     salary   basic_salary, currency, bank_name, iban                 shown only with View on hr_salary;
                                                                       written only with View + Edit on hr_salary
     ids      id_type, id_number, id_expiry, passport_number,
              passport_expiry; the number of an identity document     shown with Edit on hr_employees or View on hr_salary
              (iqama, national ID, passport, visa, work permit) and
              its file
   A restricted field is left out of the response entirely (never sent as null or "***"), and the response says which
   groups were withheld (`restricted`), so a page can show "Restricted" instead of an empty value. */

const HR_MODULES = ['hr_dashboard', 'hr_employees', 'hr_org_structure', 'hr_documents', 'hr_salary', 'hr_settings'];
const SALARY_FIELDS = ['basic_salary', 'currency', 'bank_name', 'iban'];
const ID_FIELDS = ['id_type', 'id_number', 'id_expiry', 'passport_number', 'passport_expiry'];
const ID_DOC_TYPES = ['iqama', 'national_id', 'passport', 'visa', 'work_permit'];

const ENUMS = {
  employment_category: ['employee', 'volunteer'],
  status: ['active', 'inactive', 'terminated'],
  gender: ['male', 'female'],
  marital_status: ['single', 'married', 'divorced', 'widowed'],
  id_type: ['iqama', 'national_id', 'passport', 'other'],
  contract_type: ['fixed_term', 'indefinite', 'part_time', 'temporary', 'internship', 'volunteer', 'other'],
  doc_type: ['iqama', 'national_id', 'passport', 'visa', 'work_permit', 'contract', 'certificate', 'license', 'medical', 'insurance', 'photo', 'company_registration', 'other'],
};
const ORG_KINDS = ['branch', 'department', 'section', 'job_title', 'work_location', 'team'];
const ORG_PARENT = { department: 'branch_id', section: 'department_id', team: 'department_id' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
function isDate(value) {
  if (!DATE.test(String(value))) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
const isUuid = value => UUID.test(String(value));

/* ── Access ───────────────────────────────────────────────────────────────────────────────────────────────────── */

/* perms: { moduleId: { view, add, edit, delete, export, ... } } as resolved by the shared module authorization. */
function accessFrom(perms) {
  const p = id => (perms && perms[id]) || {};
  const salary = !!p('hr_salary').view;
  return { salary, salaryEdit: salary && !!p('hr_salary').edit, ids: !!p('hr_employees').edit || salary };
}

function withoutFields(object, fields) {
  if (!object || typeof object !== 'object') return object;
  const out = { ...object };
  for (const f of fields) delete out[f];
  return out;
}

function maskEmployee(row, access) {
  if (!row || typeof row !== 'object') return row;
  let out = withoutFields(row, ['idempotency_key', 'source_snapshot']);
  if (!access.salary) out = withoutFields(out, SALARY_FIELDS);
  if (!access.ids) out = withoutFields(out, ID_FIELDS);
  out.restricted = { salary: !access.salary, ids: !access.ids };
  return out;
}

/* History rows: a salary change is shown only as "salary changed" without amounts; other rows lose restricted values. */
function maskHistoryRow(row, access) {
  if (!row || typeof row !== 'object') return row;
  const hidden = [...(access.salary ? [] : SALARY_FIELDS), ...(access.ids ? [] : ID_FIELDS)];
  if (row.change_type === 'salary' && !access.salary) return { ...row, before: null, after: null, restricted: true };
  return { ...row, before: withoutFields(row.before, hidden), after: withoutFields(row.after, hidden), restricted: false };
}

function maskDashboard(data, access) {
  if (!data || typeof data !== 'object') return data;
  return access.salary ? { ...data, restricted: { salary: false } } : { ...data, salary: null, restricted: { salary: true } };
}

function maskDocument(doc, access) {
  if (!doc || typeof doc !== 'object') return doc;
  const out = withoutFields(doc, ['content', 'content_base64', 'idempotency_key', 'source_snapshot']);
  const identity = ID_DOC_TYPES.includes(out.doc_type);
  if (identity && !access.ids) { delete out.number; out.file_restricted = true; } else out.file_restricted = false;
  return out;
}

/* ── Input ────────────────────────────────────────────────────────────────────────────────────────────────────── */

const TEXT_MAX = {
  employee_number: 40, full_name: 200, full_name_ar: 200, nationality: 80, id_number: 40, passport_number: 40, phone: 40,
  email: 200, address: 500, bank_name: 120, iban: 40, notes: 4000, currency: 3,
};
const DATE_FIELDS = ['birth_date', 'id_expiry', 'passport_expiry', 'hire_date', 'probation_end', 'contract_end'];
const UUID_FIELDS = ['branch_id', 'department_id', 'section_id', 'job_title_id', 'work_location_id', 'manager_id', 'photo_document_id'];
const ENUM_FIELDS = ['employment_category', 'gender', 'marital_status', 'id_type', 'contract_type'];

const blank = v => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/* A request body -> the payload hr_save_employee receives. Keeps only fields the caller may write and that were sent
   (a missing key keeps the stored value). Returns { payload, errors } where errors maps a field to a code. */
function cleanEmployeeInput(body, { access, creating, admin }) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const payload = {};
  const errors = {};
  const writable = new Set([...Object.keys(TEXT_MAX), ...DATE_FIELDS, ...UUID_FIELDS, ...ENUM_FIELDS, 'basic_salary', 'custom_fields']);
  if (creating) writable.add('status');
  if (!access.salaryEdit) for (const f of SALARY_FIELDS) writable.delete(f);
  for (const key of Object.keys(input)) {
    if (!writable.has(key)) continue;
    const value = input[key];
    if (blank(value)) { payload[key] = null; continue; }
    if (TEXT_MAX[key]) {
      const text = String(value).trim();
      if (text.length > TEXT_MAX[key]) errors[key] = 'TOO_LONG';
      else if (key === 'email' && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(text)) errors[key] = 'INVALID_EMAIL';
      else if (key === 'currency' && !/^[A-Za-z]{3}$/.test(text)) errors[key] = 'INVALID_VALUE';
      else if (key === 'iban' && !/^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$/.test(text.replace(/\s/g, '').toUpperCase())) errors[key] = 'INVALID_IBAN';
      else payload[key] = text;
    } else if (DATE_FIELDS.includes(key)) {
      if (isDate(value)) payload[key] = value; else errors[key] = 'INVALID_DATE';
    } else if (UUID_FIELDS.includes(key)) {
      if (isUuid(value)) payload[key] = String(value); else errors[key] = 'INVALID_REFERENCE';
    } else if (ENUM_FIELDS.includes(key) || key === 'status') {
      if ((ENUMS[key] || []).includes(value)) payload[key] = value; else errors[key] = 'INVALID_ENUM';
    } else if (key === 'basic_salary') {
      const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
      if (!Number.isFinite(n) || n < 0 || n >= 1e12) errors[key] = 'INVALID_VALUE'; else payload[key] = Math.round(n * 100) / 100;
    } else if (key === 'custom_fields') {
      const ok = typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 50
        && Object.entries(value).every(([k, v]) => k.length <= 60 && (v === null || ['string', 'number', 'boolean'].includes(typeof v)) && String(v ?? '').length <= 500);
      if (ok) payload[key] = value; else errors[key] = 'INVALID_VALUE';
    }
  }
  if (creating && blank(payload.full_name)) errors.full_name = errors.full_name || 'REQUIRED';
  if (!creating && has(payload, 'full_name') && blank(payload.full_name)) errors.full_name = 'REQUIRED';
  /* Linking a login is an administrator's decision (an employee is not a login; nothing is created). */
  if (admin && has(input, 'platform_user_email')) {
    const email = String(input.platform_user_email || '').trim().toLowerCase();
    if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) errors.platform_user_email = 'INVALID_EMAIL';
    else payload.platform_user_email = email || null;
  }
  for (const meta of ['updated_at', 'idempotency_key', 'change_reason']) {
    if (!blank(input[meta])) payload[meta] = String(input[meta]).slice(0, meta === 'change_reason' ? 500 : 200);
  }
  if (!blank(input.effective_date)) { if (isDate(input.effective_date)) payload.effective_date = input.effective_date; else errors.effective_date = 'INVALID_DATE'; }
  return { payload, errors };
}

function cleanOrgInput(kind, body) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const payload = {};
  const errors = {};
  for (const key of ['name', 'name_ar', 'code']) {
    if (!has(input, key)) continue;
    const text = blank(input[key]) ? null : String(input[key]).trim();
    if (text && text.length > (key === 'code' ? 40 : 200)) errors[key] = 'TOO_LONG'; else payload[key] = text;
  }
  const parent = ORG_PARENT[kind];
  if (parent && has(input, parent)) {
    if (blank(input[parent])) payload[parent] = null; else if (isUuid(input[parent])) payload[parent] = String(input[parent]); else errors[parent] = 'INVALID_REFERENCE';
  }
  if (has(input, 'updated_at') && !blank(input.updated_at)) payload.updated_at = String(input.updated_at).slice(0, 64);
  return { payload, errors };
}

function cleanDocumentInput(body, { creating }) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const payload = {};
  const errors = {};
  if (has(input, 'employee_id')) {
    if (blank(input.employee_id)) payload.employee_id = null; else if (isUuid(input.employee_id)) payload.employee_id = String(input.employee_id); else errors.employee_id = 'INVALID_REFERENCE';
  }
  if (has(input, 'doc_type')) { if (ENUMS.doc_type.includes(input.doc_type)) payload.doc_type = input.doc_type; else errors.doc_type = 'INVALID_ENUM'; }
  for (const [key, max] of [['title', 200], ['number', 80], ['note', 500]]) {
    if (!has(input, key)) continue;
    const text = blank(input[key]) ? null : String(input[key]).trim();
    if (text && text.length > max) errors[key] = 'TOO_LONG'; else payload[key] = text;
  }
  for (const key of ['issue_date', 'expiry_date']) {
    if (!has(input, key)) continue;
    if (blank(input[key])) payload[key] = null; else if (isDate(input[key])) payload[key] = input[key]; else errors[key] = 'INVALID_DATE';
  }
  if (creating) {
    if (!payload.doc_type && !errors.doc_type) errors.doc_type = 'REQUIRED';
    if (blank(payload.title) && !errors.title) errors.title = 'REQUIRED';
  }
  for (const meta of ['updated_at', 'idempotency_key']) if (!blank(input[meta])) payload[meta] = String(input[meta]).slice(0, 200);
  return { payload, errors };
}

/* Query string -> hr_employee_list filters. Unknown values are refused here, not passed on. */
const LIST_STATUSES = ['active', 'inactive', 'terminated', 'not_active', 'all'];
const LIST_SORTS = ['name', 'number', 'hire_date', 'department', 'status', 'created'];
function employeeFilters(params) {
  const get = k => (params.get(k) || '').trim();
  const filters = {};
  const errors = {};
  if (get('q')) filters.q = get('q').slice(0, 100);
  if (get('status')) { if (LIST_STATUSES.includes(get('status'))) filters.status = get('status'); else errors.status = 'INVALID_ENUM'; }
  if (get('category')) { if (ENUMS.employment_category.includes(get('category'))) filters.category = get('category'); else errors.category = 'INVALID_ENUM'; }
  for (const [param, key] of [['branch', 'branch_id'], ['department', 'department_id'], ['section', 'section_id'], ['location', 'work_location_id'], ['job', 'job_title_id']]) {
    if (!get(param)) continue;
    if (isUuid(get(param))) filters[key] = get(param); else errors[param] = 'INVALID_REFERENCE';
  }
  if (get('sort')) { if (LIST_SORTS.includes(get('sort'))) filters.sort = get('sort'); else errors.sort = 'INVALID_ENUM'; }
  if (get('dir')) filters.dir = get('dir') === 'desc' ? 'desc' : 'asc';
  const page = Number(get('page') || 1);
  const size = Number(get('pageSize') || get('page_size') || 25);
  filters.page = Number.isInteger(page) && page > 0 ? page : 1;
  filters.page_size = Number.isInteger(size) && size > 0 ? Math.min(size, 500) : 25;
  return { filters, errors };
}

function documentFilters(params) {
  const get = k => (params.get(k) || '').trim();
  const filters = {};
  const errors = {};
  if (get('employee')) { if (isUuid(get('employee'))) filters.employee_id = get('employee'); else errors.employee = 'INVALID_REFERENCE'; }
  if (get('scope')) { if (['all', 'company', 'employee'].includes(get('scope'))) filters.scope = get('scope'); else errors.scope = 'INVALID_ENUM'; }
  if (get('type')) { if (ENUMS.doc_type.includes(get('type'))) filters.doc_type = get('type'); else errors.type = 'INVALID_ENUM'; }
  if (get('expiry')) { if (['expired', '30', '60', '90', 'none'].includes(get('expiry'))) filters.expiry = get('expiry'); else errors.expiry = 'INVALID_ENUM'; }
  if (get('active_only') === '1' || get('active_only') === 'true') filters.active_only = 'true';
  if (get('q')) filters.q = get('q').slice(0, 100);
  const page = Number(get('page') || 1);
  const size = Number(get('pageSize') || 25);
  filters.page = Number.isInteger(page) && page > 0 ? page : 1;
  filters.page_size = Number.isInteger(size) && size > 0 ? Math.min(size, 200) : 25;
  return { filters, errors };
}

/* ── Excel export ─────────────────────────────────────────────────────────────────────────────────────────────── */

const LABELS = {
  status: { active: ['Active', 'نشط'], inactive: ['Inactive', 'غير نشط'], terminated: ['Terminated', 'منتهي الخدمة'] },
  employment_category: { employee: ['Employee', 'موظف'], volunteer: ['Volunteer', 'متطوع'] },
  gender: { male: ['Male', 'ذكر'], female: ['Female', 'أنثى'] },
  id_type: { iqama: ['Iqama', 'إقامة'], national_id: ['National ID', 'هوية وطنية'], passport: ['Passport', 'جواز سفر'], other: ['Other', 'أخرى'] },
  contract_type: { fixed_term: ['Fixed term', 'محدد المدة'], indefinite: ['Indefinite', 'غير محدد المدة'], part_time: ['Part time', 'دوام جزئي'],
    temporary: ['Temporary', 'مؤقت'], internship: ['Internship', 'تدريب'], volunteer: ['Volunteer agreement', 'اتفاقية تطوع'], other: ['Other', 'أخرى'] },
};

function exportColumns(access, lang) {
  const ar = lang === 'ar';
  const c = (key, en, arText) => ({ key, header: ar ? arText : en });
  return [
    c('employee_number', 'Employee No.', 'الرقم الوظيفي'), c('full_name', 'Name', 'الاسم'), c('full_name_ar', 'Name (Arabic)', 'الاسم بالعربية'),
    c('employment_category', 'Category', 'الفئة'), c('status', 'Status', 'الحالة'), c('branch', 'Branch', 'الفرع'),
    c('department', 'Department', 'القسم'), c('section', 'Section', 'الشعبة'), c('job_title', 'Job title', 'المسمى الوظيفي'),
    c('work_location', 'Work location', 'موقع العمل'), c('manager', 'Manager', 'المدير المباشر'), c('hire_date', 'Hire date', 'تاريخ التعيين'),
    c('contract_type', 'Contract', 'نوع العقد'), c('contract_end', 'Contract end', 'نهاية العقد'), c('gender', 'Gender', 'الجنس'),
    c('nationality', 'Nationality', 'الجنسية'), c('phone', 'Phone', 'الجوال'), c('email', 'Email', 'البريد الإلكتروني'),
    ...(access.ids ? [c('id_type', 'ID type', 'نوع الهوية'), c('id_number', 'ID number', 'رقم الهوية'), c('id_expiry', 'ID expiry', 'انتهاء الهوية'),
      c('passport_number', 'Passport No.', 'رقم الجواز'), c('passport_expiry', 'Passport expiry', 'انتهاء الجواز')] : []),
    ...(access.salary ? [c('basic_salary', 'Basic salary', 'الراتب الأساسي'), c('currency', 'Currency', 'العملة'),
      c('bank_name', 'Bank', 'البنك'), c('iban', 'IBAN', 'الآيبان')] : []),
  ];
}

function exportRow(row, access, lang) {
  const i = lang === 'ar' ? 1 : 0;
  const label = (group, value) => (value && LABELS[group][value] ? LABELS[group][value][i] : value || '');
  const pick = (en, arText) => (lang === 'ar' ? arText || en : en || arText) || '';
  const masked = maskEmployee(row, access);
  const out = {
    employee_number: masked.employee_number || '', full_name: masked.full_name || '', full_name_ar: masked.full_name_ar || '',
    employment_category: label('employment_category', masked.employment_category), status: label('status', masked.status),
    branch: pick(masked.branch_name, masked.branch_name_ar), department: pick(masked.department_name, masked.department_name_ar),
    section: pick(masked.section_name, masked.section_name_ar), job_title: pick(masked.job_title_name, masked.job_title_name_ar),
    work_location: pick(masked.work_location_name, masked.work_location_name_ar), manager: pick(masked.manager_name, masked.manager_name_ar),
    hire_date: masked.hire_date || '', contract_type: label('contract_type', masked.contract_type), contract_end: masked.contract_end || '',
    gender: label('gender', masked.gender), nationality: masked.nationality || '', phone: masked.phone || '', email: masked.email || '',
  };
  if (access.ids) Object.assign(out, { id_type: label('id_type', masked.id_type), id_number: masked.id_number || '', id_expiry: masked.id_expiry || '',
    passport_number: masked.passport_number || '', passport_expiry: masked.passport_expiry || '' });
  if (access.salary) Object.assign(out, { basic_salary: masked.basic_salary == null ? '' : Number(masked.basic_salary), currency: masked.currency || '',
    bank_name: masked.bank_name || '', iban: masked.iban || '' });
  return out;
}

module.exports = {
  HR_MODULES, SALARY_FIELDS, ID_FIELDS, ID_DOC_TYPES, ENUMS, ORG_KINDS, ORG_PARENT, LABELS, isDate, isUuid,
  accessFrom, maskEmployee, maskHistoryRow, maskDashboard, maskDocument,
  cleanEmployeeInput, cleanOrgInput, cleanDocumentInput, employeeFilters, documentFilters, exportColumns, exportRow,
};

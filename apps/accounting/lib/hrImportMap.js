'use strict';

/* SmartLife HR employee record -> hr_save_employee payload (supabase/hr-schema-v01-core.sql). Pure: no database, no
   network, no file access. SmartLife stays read-only; this only shapes a record that was already captured.

   NOT FINISHED: the capture format of SmartLife's HR employee records has not been confirmed here. Every field
   selector below marked TODO is a placeholder to be checked against the real capture (do not guess from memory). A
   selector that finds nothing returns undefined, and an undefined field is left out of the payload, so an unconfirmed
   selector can never overwrite a value already stored.

   Rules that hold whatever the format:
     - source_system is 'smartlife_hr' and source_record_id is the SmartLife employee id (as text). hr_save_employee
       treats a second save of the same source record as an update of its row, so an import can be re-run.
     - source_snapshot keeps the whole captured record unchanged, for audit and for fixing a mapping later.
     - Organization units are resolved through `resolve` (SmartLife id -> hr_* uuid, after the units themselves were
       imported with source_system 'smartlife_hr'); an unknown unit is reported in `unresolved` and left empty, never
       invented.
     - Status: a new record may be created inactive or terminated; an existing record's status is changed through
       hr_set_employee_status (the import runner must do that separately; hr_save_employee refuses it).
     - Nothing here links a login: platform_user_id is never set by an import. */

const SOURCE_SYSTEM = 'smartlife_hr';

const text = v => (v === null || v === undefined || String(v).trim() === '' ? undefined : String(v).trim());

/* Dates as YYYY-MM-DD. Accepts an ISO date or date-time and dd/mm/yyyy (TODO: confirm which one SmartLife sends). */
function date(v) {
  const s = text(v);
  if (!s) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s);
  if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
  return undefined;
}

function amount(v) {
  if (v === null || v === undefined || v === '') return undefined;
  const n = Number(String(v).replace(/,/g, ''));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : undefined;
}

/* Value maps from SmartLife's codes to ours. TODO: fill from the real capture; an unmapped value is reported. */
const GENDER = { male: 'male', m: 'male', female: 'female', f: 'female', 'ذكر': 'male', 'أنثى': 'female' };
const STATUS = { active: 'active', 1: 'active', inactive: 'inactive', 0: 'inactive', terminated: 'terminated' };
const MARITAL = { single: 'single', married: 'married', divorced: 'divorced', widowed: 'widowed' };
const ID_TYPE = { iqama: 'iqama', national_id: 'national_id', passport: 'passport' };

/* Field selectors: record -> raw value. Every one of these is a TODO until checked against the capture. */
const SELECT = {
  id: r => r.id,                                         // TODO: confirm the SmartLife employee id field
  employee_number: r => r.code ?? r.employee_number,     // TODO: confirm
  full_name: r => r.name_en ?? r.name,                   // TODO: confirm
  full_name_ar: r => r.name_ar,                          // TODO: confirm
  status: r => r.status,                                 // TODO: confirm values
  gender: r => r.gender,                                 // TODO: confirm values
  birth_date: r => r.birth_date,                         // TODO: confirm field and date format
  nationality: r => r.nationality,                       // TODO: confirm (name or code?)
  marital_status: r => r.marital_status,                 // TODO: confirm
  id_type: r => r.id_type,                               // TODO: confirm
  id_number: r => r.id_number,                           // TODO: confirm
  id_expiry: r => r.id_expiry,                           // TODO: confirm
  passport_number: r => r.passport_number,               // TODO: confirm
  passport_expiry: r => r.passport_expiry,               // TODO: confirm
  phone: r => r.phone ?? r.mobile,                       // TODO: confirm
  email: r => r.email,                                   // TODO: confirm
  address: r => r.address,                               // TODO: confirm
  hire_date: r => r.hire_date,                           // TODO: confirm
  contract_end: r => r.contract_end,                     // TODO: confirm
  termination_date: r => r.termination_date,             // TODO: confirm
  basic_salary: r => r.basic_salary ?? r.salary,         // TODO: confirm (basic only, never a total with allowances)
  bank_name: r => r.bank_name,                           // TODO: confirm
  iban: r => r.iban,                                     // TODO: confirm
  branch: r => r.branch_id,                              // TODO: confirm (SmartLife branch / warehouse id?)
  department: r => r.department_id,                      // TODO: confirm
  section: r => r.section_id,                            // TODO: confirm
  job_title: r => r.job_id ?? r.job_title_id,            // TODO: confirm
  work_location: r => r.location_id,                     // TODO: confirm
  manager: r => r.manager_id,                            // TODO: confirm (employee id of the manager)
  category: r => r.category,                             // TODO: is there a volunteer flag?
};

/* record: one captured SmartLife HR employee. resolve: optional { branch, department, section, job_title,
   work_location, employee } functions from a SmartLife id to our uuid (or null). Returns { payload, unresolved,
   unmapped } where unresolved lists references not found and unmapped lists values with no translation. Throws when
   the record has no SmartLife id or no name (those cannot be imported safely). */
function mapSmartLifeEmployee(record, resolve = {}) {
  if (!record || typeof record !== 'object') throw new Error('A SmartLife employee record is required.');
  const sourceId = text(SELECT.id(record));
  if (!sourceId) throw new Error('The SmartLife employee record has no id.');
  const unresolved = [];
  const unmapped = [];
  const translate = (map, raw, field) => {
    const key = text(raw);
    if (key === undefined) return undefined;
    const hit = map[key.toLowerCase()] ?? map[key];
    if (!hit) unmapped.push({ field, value: key });
    return hit;
  };
  const ref = (kind, field, raw) => {
    const key = text(raw);
    if (key === undefined) return undefined;
    const id = typeof resolve[kind] === 'function' ? resolve[kind](key) : null;
    if (!id) { unresolved.push({ field, source_id: key }); return undefined; }
    return id;
  };

  const payload = {
    source_system: SOURCE_SYSTEM,
    source_record_id: sourceId,
    source_snapshot: record,
    employee_number: text(SELECT.employee_number(record)),
    full_name: text(SELECT.full_name(record)) || text(SELECT.full_name_ar(record)),
    full_name_ar: text(SELECT.full_name_ar(record)),
    gender: translate(GENDER, SELECT.gender(record), 'gender'),
    birth_date: date(SELECT.birth_date(record)),
    nationality: text(SELECT.nationality(record)),
    marital_status: translate(MARITAL, SELECT.marital_status(record), 'marital_status'),
    id_type: translate(ID_TYPE, SELECT.id_type(record), 'id_type'),
    id_number: text(SELECT.id_number(record)),
    id_expiry: date(SELECT.id_expiry(record)),
    passport_number: text(SELECT.passport_number(record)),
    passport_expiry: date(SELECT.passport_expiry(record)),
    phone: text(SELECT.phone(record)),
    email: text(SELECT.email(record)),
    address: text(SELECT.address(record)),
    hire_date: date(SELECT.hire_date(record)),
    contract_end: date(SELECT.contract_end(record)),
    basic_salary: amount(SELECT.basic_salary(record)),
    bank_name: text(SELECT.bank_name(record)),
    iban: text(SELECT.iban(record)),
    branch_id: ref('branch', 'branch_id', SELECT.branch(record)),
    department_id: ref('department', 'department_id', SELECT.department(record)),
    section_id: ref('section', 'section_id', SELECT.section(record)),
    job_title_id: ref('job_title', 'job_title_id', SELECT.job_title(record)),
    work_location_id: ref('work_location', 'work_location_id', SELECT.work_location(record)),
    manager_id: ref('employee', 'manager_id', SELECT.manager(record)),
  };
  if (!payload.full_name) throw new Error(`SmartLife employee ${sourceId} has no name.`);
  const status = translate(STATUS, SELECT.status(record), 'status');
  if (status) {
    payload.status = status;   // honoured on create only (see the header)
    if (status === 'terminated') payload.termination_date = date(SELECT.termination_date(record));
  }
  const category = text(SELECT.category(record));
  if (category && /volunt|تطوع/i.test(category)) payload.employment_category = 'volunteer';
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return { payload, unresolved, unmapped };
}

module.exports = { SOURCE_SYSTEM, SELECT, mapSmartLifeEmployee, date, amount };

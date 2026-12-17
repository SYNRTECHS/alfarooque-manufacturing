-- Human Resources v01: the core HR record inside the Accounting app.
--
-- Additive and re-runnable. Creates 11 tables, one sequence, one trigger and 17 functions, all named hr_*. No existing
-- table, view, function or row is changed. Same Supabase project as every other app; isolated by the hr_ prefix.
--
-- TABLES
--   Organization (same shape each: id, code, name, name_ar, is_active, source_system, source_record_id,
--   source_snapshot, created_at/updated_at, created_by/updated_by):
--     hr_branches, hr_departments (branch_id), hr_sections (department_id, required), hr_job_titles,
--     hr_work_locations, hr_teams (department_id) and hr_team_members (team, employee, role member|lead).
--   hr_employees              one row per person. An employee is NOT a login: platform_user_id is an optional link to
--                             platform_users set by an administrator, never created automatically. Never deleted
--                             (a trigger refuses DELETE): people leave through status inactive or terminated.
--   hr_employee_documents     employee documents (employee_id set) and company documents (employee_id null), with
--                             an optional file stored in the row (bytea, 4 MB, same rules as acc_attachments in
--                             acc-schema-v16). Soft-deleted only.
--   hr_employee_history       hire, transfer, job change, salary, status, manager and contract changes with the
--                             values before and after, effective date, actor and reason. Append-only.
--   hr_audit                  every write by the functions below: table, record, action, actor, time, row before
--                             and after. Append-only.
--
-- FUNCTIONS (plpgsql or sql, search_path = public, SECURITY INVOKER: they run with the caller's rights, which is the
-- service role of the Accounting server; nobody else can execute them)
--   hr_save_employee(p_payload, p_actor)               create or update in one transaction; validates every enum and
--                                                      reference; writes history and audit; refuses deleting;
--                                                      idempotent create through idempotency_key; a source record
--                                                      (source_system + source_record_id) saved again updates its row.
--   hr_set_employee_status(p_id, p_status, p_reason, p_actor, p_effective_date)
--   hr_save_org_unit(p_kind, p_payload, p_actor)       the six organization tables; deactivation refused while the
--                                                      unit still has active employees or active child units.
--   hr_set_team_members(p_team_id, p_members, p_actor) replaces a team's members.
--   hr_employee_view(e), hr_employee_get(p_id), hr_employee_list(p_filters), hr_org_units(p_kind), hr_lookups()
--   hr_save_document(p_payload, p_actor), hr_document_attach(p_id, ...), hr_document_content(p_id),
--   hr_document_delete(p_id, p_actor), hr_document_list(p_filters)
--   hr_dashboard(p_from, p_to, p_branch, p_department)  real counts only (see the function). Salary figures are
--                                                      basic_salary only until payroll components exist.
--
-- ERRORS are raised as 'HR:<CODE>' or 'HR:<CODE>:<field>'; apps/accounting/lib/hrStore.js maps them to messages.
--
-- ACCESS: RLS is enabled on every table with no policies; anon and authenticated have no table or function rights;
-- the service role may execute exactly the functions below. History and audit cannot be updated or deleted by the
-- service role, and employees cannot be deleted by it.

begin;

-- ====================================================================== organization
create table if not exists public.hr_branches (
  id               uuid primary key default gen_random_uuid(),
  code             text check (code is null or length(code) between 1 and 40),
  name             text not null check (length(btrim(name)) between 1 and 200),
  name_ar          text check (name_ar is null or length(name_ar) <= 200),
  is_active        boolean not null default true,
  source_system    text,
  source_record_id text,
  source_snapshot  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid,
  updated_by       uuid,
  constraint hr_branches_source_chk check ((source_system is null) = (source_record_id is null))
);
create unique index if not exists hr_branches_code_uk on public.hr_branches (upper(code)) where code is not null;
create unique index if not exists hr_branches_source_uk on public.hr_branches (source_system, source_record_id) where source_record_id is not null;

create table if not exists public.hr_departments (
  id               uuid primary key default gen_random_uuid(),
  branch_id        uuid references public.hr_branches (id),
  code             text check (code is null or length(code) between 1 and 40),
  name             text not null check (length(btrim(name)) between 1 and 200),
  name_ar          text check (name_ar is null or length(name_ar) <= 200),
  is_active        boolean not null default true,
  source_system    text,
  source_record_id text,
  source_snapshot  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid,
  updated_by       uuid,
  constraint hr_departments_source_chk check ((source_system is null) = (source_record_id is null))
);
create unique index if not exists hr_departments_code_uk on public.hr_departments (upper(code)) where code is not null;
create unique index if not exists hr_departments_source_uk on public.hr_departments (source_system, source_record_id) where source_record_id is not null;
create index if not exists hr_departments_branch_idx on public.hr_departments (branch_id);

create table if not exists public.hr_sections (
  id               uuid primary key default gen_random_uuid(),
  department_id    uuid not null references public.hr_departments (id),
  code             text check (code is null or length(code) between 1 and 40),
  name             text not null check (length(btrim(name)) between 1 and 200),
  name_ar          text check (name_ar is null or length(name_ar) <= 200),
  is_active        boolean not null default true,
  source_system    text,
  source_record_id text,
  source_snapshot  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid,
  updated_by       uuid,
  constraint hr_sections_source_chk check ((source_system is null) = (source_record_id is null))
);
create unique index if not exists hr_sections_code_uk on public.hr_sections (upper(code)) where code is not null;
create unique index if not exists hr_sections_source_uk on public.hr_sections (source_system, source_record_id) where source_record_id is not null;
create index if not exists hr_sections_department_idx on public.hr_sections (department_id);

create table if not exists public.hr_job_titles (
  id               uuid primary key default gen_random_uuid(),
  code             text check (code is null or length(code) between 1 and 40),
  name             text not null check (length(btrim(name)) between 1 and 200),
  name_ar          text check (name_ar is null or length(name_ar) <= 200),
  is_active        boolean not null default true,
  source_system    text,
  source_record_id text,
  source_snapshot  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid,
  updated_by       uuid,
  constraint hr_job_titles_source_chk check ((source_system is null) = (source_record_id is null))
);
create unique index if not exists hr_job_titles_code_uk on public.hr_job_titles (upper(code)) where code is not null;
create unique index if not exists hr_job_titles_source_uk on public.hr_job_titles (source_system, source_record_id) where source_record_id is not null;

create table if not exists public.hr_work_locations (
  id               uuid primary key default gen_random_uuid(),
  code             text check (code is null or length(code) between 1 and 40),
  name             text not null check (length(btrim(name)) between 1 and 200),
  name_ar          text check (name_ar is null or length(name_ar) <= 200),
  is_active        boolean not null default true,
  source_system    text,
  source_record_id text,
  source_snapshot  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid,
  updated_by       uuid,
  constraint hr_work_locations_source_chk check ((source_system is null) = (source_record_id is null))
);
create unique index if not exists hr_work_locations_code_uk on public.hr_work_locations (upper(code)) where code is not null;
create unique index if not exists hr_work_locations_source_uk on public.hr_work_locations (source_system, source_record_id) where source_record_id is not null;

create table if not exists public.hr_teams (
  id               uuid primary key default gen_random_uuid(),
  department_id    uuid references public.hr_departments (id),
  code             text check (code is null or length(code) between 1 and 40),
  name             text not null check (length(btrim(name)) between 1 and 200),
  name_ar          text check (name_ar is null or length(name_ar) <= 200),
  is_active        boolean not null default true,
  source_system    text,
  source_record_id text,
  source_snapshot  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid,
  updated_by       uuid,
  constraint hr_teams_source_chk check ((source_system is null) = (source_record_id is null))
);
create unique index if not exists hr_teams_code_uk on public.hr_teams (upper(code)) where code is not null;
create unique index if not exists hr_teams_source_uk on public.hr_teams (source_system, source_record_id) where source_record_id is not null;

-- ====================================================================== employees
create sequence if not exists public.hr_employee_number_seq;

create table if not exists public.hr_employees (
  id                  uuid primary key default gen_random_uuid(),
  employee_number     text not null check (length(btrim(employee_number)) between 1 and 40),
  full_name           text not null check (length(btrim(full_name)) between 1 and 200),
  full_name_ar        text check (full_name_ar is null or length(full_name_ar) <= 200),
  employment_category text not null default 'employee' check (employment_category in ('employee', 'volunteer')),
  status              text not null default 'active' check (status in ('active', 'inactive', 'terminated')),
  gender              text check (gender is null or gender in ('male', 'female')),
  birth_date          date,
  nationality         text check (nationality is null or length(nationality) <= 80),
  marital_status      text check (marital_status is null or marital_status in ('single', 'married', 'divorced', 'widowed')),
  id_type             text check (id_type is null or id_type in ('iqama', 'national_id', 'passport', 'other')),
  id_number           text check (id_number is null or length(id_number) <= 40),
  id_expiry           date,
  passport_number     text check (passport_number is null or length(passport_number) <= 40),
  passport_expiry     date,
  phone               text check (phone is null or length(phone) <= 40),
  email               text check (email is null or email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  address             text check (address is null or length(address) <= 500),
  branch_id           uuid references public.hr_branches (id),
  department_id       uuid references public.hr_departments (id),
  section_id          uuid references public.hr_sections (id),
  job_title_id        uuid references public.hr_job_titles (id),
  work_location_id    uuid references public.hr_work_locations (id),
  manager_id          uuid references public.hr_employees (id),
  hire_date           date,
  probation_end       date,
  contract_type       text check (contract_type is null or contract_type in ('fixed_term', 'indefinite', 'part_time', 'temporary', 'internship', 'volunteer', 'other')),
  contract_end        date,
  termination_date    date,
  termination_reason  text check (termination_reason is null or length(termination_reason) <= 500),
  basic_salary        numeric(14,2) check (basic_salary is null or basic_salary >= 0),
  currency            text not null default 'SAR' check (currency ~ '^[A-Z]{3}$'),
  bank_name           text check (bank_name is null or length(bank_name) <= 120),
  -- Loose IBAN shape (country, check digits, 10-30 characters); Saudi IBANs are SA + 22 digits.
  iban                text check (iban is null or iban ~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$'),
  photo_document_id   uuid,
  platform_user_id    uuid references public.platform_users (id) on delete set null,
  custom_fields       jsonb not null default '{}'::jsonb check (jsonb_typeof(custom_fields) = 'object'),
  notes               text check (notes is null or length(notes) <= 4000),
  idempotency_key     text check (idempotency_key is null or length(idempotency_key) between 8 and 200),
  source_system       text,
  source_record_id    text,
  source_snapshot     jsonb,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  created_by          uuid,
  updated_by          uuid,
  constraint hr_employees_source_chk check ((source_system is null) = (source_record_id is null)),
  constraint hr_employees_manager_chk check (manager_id is null or manager_id <> id),
  constraint hr_employees_probation_chk check (probation_end is null or hire_date is null or probation_end >= hire_date),
  constraint hr_employees_contract_chk check (contract_end is null or hire_date is null or contract_end >= hire_date)
);
create unique index if not exists hr_employees_number_uk on public.hr_employees (upper(employee_number));
create unique index if not exists hr_employees_idempotency_uk on public.hr_employees (idempotency_key) where idempotency_key is not null;
create unique index if not exists hr_employees_source_uk on public.hr_employees (source_system, source_record_id) where source_record_id is not null;
-- One employee record per login at most.
create unique index if not exists hr_employees_platform_user_uk on public.hr_employees (platform_user_id) where platform_user_id is not null;
create index if not exists hr_employees_status_idx on public.hr_employees (status, employment_category);
create index if not exists hr_employees_branch_idx on public.hr_employees (branch_id);
create index if not exists hr_employees_department_idx on public.hr_employees (department_id);
create index if not exists hr_employees_section_idx on public.hr_employees (section_id);
create index if not exists hr_employees_job_title_idx on public.hr_employees (job_title_id);
create index if not exists hr_employees_work_location_idx on public.hr_employees (work_location_id);
create index if not exists hr_employees_manager_idx on public.hr_employees (manager_id);

-- People are never deleted: they leave through status inactive or terminated, so their history stays complete.
-- The company's business date (Riyadh): every date default and comparison in this file uses it, so a status change
-- and the dashboard agree around midnight.
create or replace function public.hr_today() returns date language sql stable set search_path = public as $$
  select (now() at time zone 'Asia/Riyadh')::date
$$;

create or replace function public.hr_refuse_employee_delete() returns trigger language plpgsql set search_path = public as $$
begin
  raise exception 'HR:DELETE_NOT_ALLOWED';
end $$;
drop trigger if exists hr_employees_no_delete on public.hr_employees;
create trigger hr_employees_no_delete before delete on public.hr_employees for each row execute function public.hr_refuse_employee_delete();

create table if not exists public.hr_team_members (
  team_id     uuid not null references public.hr_teams (id) on delete cascade,
  employee_id uuid not null references public.hr_employees (id),
  role        text not null default 'member' check (role in ('member', 'lead')),
  added_at    timestamptz not null default now(),
  added_by    uuid,
  primary key (team_id, employee_id)
);
create unique index if not exists hr_team_members_lead_uk on public.hr_team_members (team_id) where role = 'lead';
create index if not exists hr_team_members_employee_idx on public.hr_team_members (employee_id);

-- ====================================================================== documents
create table if not exists public.hr_employee_documents (
  id               uuid primary key default gen_random_uuid(),
  employee_id      uuid references public.hr_employees (id),          -- null = a company document
  doc_type         text not null check (doc_type in ('iqama', 'national_id', 'passport', 'visa', 'work_permit', 'contract',
                     'certificate', 'license', 'medical', 'insurance', 'photo', 'company_registration', 'other')),
  title            text not null check (length(btrim(title)) between 1 and 200),
  number           text check (number is null or length(number) <= 80),
  issue_date       date,
  expiry_date      date,
  note             text check (note is null or length(note) <= 500),
  -- A file kept elsewhere (an imported reference); the file itself, when uploaded here, is in `content`.
  storage_path     text check (storage_path is null or length(storage_path) <= 500),
  file_name        text check (file_name is null or (length(file_name) between 1 and 200 and file_name !~ '[/\\[:cntrl:]]')),
  mime_type        text check (mime_type is null or mime_type in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp',
                     'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
                     'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/csv', 'text/plain')),
  bytes            integer check (bytes is null or bytes between 1 and 4194304),
  sha256           text check (sha256 is null or sha256 ~ '^[0-9a-f]{64}$'),
  content          bytea,
  idempotency_key  text check (idempotency_key is null or length(idempotency_key) between 8 and 200),
  source_system    text,
  source_record_id text,
  source_snapshot  jsonb,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz,
  deleted_by       uuid,
  constraint hr_employee_documents_source_chk check ((source_system is null) = (source_record_id is null)),
  constraint hr_employee_documents_dates_chk check (expiry_date is null or issue_date is null or expiry_date >= issue_date),
  constraint hr_employee_documents_file_chk check (
    (content is null and file_name is null and mime_type is null and bytes is null and sha256 is null)
    or (content is not null and file_name is not null and mime_type is not null and bytes is not null and sha256 is not null
        and octet_length(content) <= 4194304 and bytes = octet_length(content) and sha256 = encode(sha256(content), 'hex')))
);
alter table public.hr_employee_documents alter column content set storage external;
create index if not exists hr_employee_documents_employee_idx on public.hr_employee_documents (employee_id) where deleted_at is null;
create index if not exists hr_employee_documents_expiry_idx on public.hr_employee_documents (expiry_date) where deleted_at is null and expiry_date is not null;
create unique index if not exists hr_employee_documents_idempotency_uk on public.hr_employee_documents (idempotency_key) where idempotency_key is not null;
create unique index if not exists hr_employee_documents_source_uk on public.hr_employee_documents (source_system, source_record_id) where source_record_id is not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'hr_employees_photo_fk') then
    alter table public.hr_employees add constraint hr_employees_photo_fk foreign key (photo_document_id) references public.hr_employee_documents (id);
  end if;
end $$;

-- ====================================================================== history and audit
create table if not exists public.hr_employee_history (
  id             uuid primary key default gen_random_uuid(),
  employee_id    uuid not null references public.hr_employees (id),
  change_type    text not null check (change_type in ('hire', 'transfer', 'job_change', 'salary', 'status', 'manager', 'contract')),
  effective_date date not null,
  before         jsonb,
  after          jsonb,
  actor          uuid,
  reason         text check (reason is null or length(reason) <= 500),
  created_at     timestamptz not null default now()
);
create index if not exists hr_employee_history_employee_idx on public.hr_employee_history (employee_id, created_at desc);

create table if not exists public.hr_audit (
  id         bigint generated always as identity primary key,
  table_name text not null,
  record_id  uuid not null,
  action     text not null check (action in ('create', 'update', 'status', 'activate', 'deactivate', 'members', 'file_upload', 'archive')),
  actor      uuid,
  at         timestamptz not null default now(),
  before     jsonb,
  after      jsonb
);
create index if not exists hr_audit_record_idx on public.hr_audit (table_name, record_id, at desc);

alter table public.hr_branches enable row level security;
alter table public.hr_departments enable row level security;
alter table public.hr_sections enable row level security;
alter table public.hr_job_titles enable row level security;
alter table public.hr_work_locations enable row level security;
alter table public.hr_teams enable row level security;
alter table public.hr_team_members enable row level security;
alter table public.hr_employees enable row level security;
alter table public.hr_employee_documents enable row level security;
alter table public.hr_employee_history enable row level security;
alter table public.hr_audit enable row level security;

comment on table public.hr_employees is 'HR employee and volunteer records (Accounting > Human Resources). Not logins: platform_user_id is an optional, admin-set link. Never deleted.';
comment on table public.hr_employee_documents is 'HR documents: employee_id null = company document. Files are stored in content (4 MB, same rules as acc_attachments). Soft delete only.';
comment on table public.hr_employee_history is 'Append-only: hire, transfer, job, salary, status, manager and contract changes with before/after values.';
comment on table public.hr_audit is 'Append-only audit of every write made by the hr_* functions.';
comment on column public.hr_employees.basic_salary is 'Basic monthly salary only. Allowances and other payroll components do not exist yet.';

-- ====================================================================== read helpers
-- One employee as JSON with the names of the units it points at. Never includes idempotency_key.
create or replace function public.hr_employee_view(e public.hr_employees) returns jsonb
language sql stable set search_path = public as $$
  select (to_jsonb(e) - 'idempotency_key' - 'source_snapshot') || jsonb_build_object(
    'branch_name', b.name, 'branch_name_ar', b.name_ar,
    'department_name', d.name, 'department_name_ar', d.name_ar,
    'section_name', s.name, 'section_name_ar', s.name_ar,
    'job_title_name', j.name, 'job_title_name_ar', j.name_ar,
    'work_location_name', w.name, 'work_location_name_ar', w.name_ar,
    'manager_name', m.full_name, 'manager_name_ar', m.full_name_ar, 'manager_number', m.employee_number)
  from (select 1) one
  left join public.hr_branches b on b.id = e.branch_id
  left join public.hr_departments d on d.id = e.department_id
  left join public.hr_sections s on s.id = e.section_id
  left join public.hr_job_titles j on j.id = e.job_title_id
  left join public.hr_work_locations w on w.id = e.work_location_id
  left join public.hr_employees m on m.id = e.manager_id;
$$;

create or replace function public.hr_employee_get(p_id uuid) returns jsonb
language sql stable set search_path = public as $$
  select public.hr_employee_view(e) from public.hr_employees e where e.id = p_id;
$$;

-- ====================================================================== hr_save_employee
create or replace function public.hr_save_employee(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql set search_path = public as $$
declare
  c_fields constant text[] := array['employee_number', 'full_name', 'full_name_ar', 'employment_category', 'status', 'gender',
    'birth_date', 'nationality', 'marital_status', 'id_type', 'id_number', 'id_expiry', 'passport_number', 'passport_expiry',
    'phone', 'email', 'address', 'branch_id', 'department_id', 'section_id', 'job_title_id', 'work_location_id', 'manager_id',
    'hire_date', 'probation_end', 'contract_type', 'contract_end', 'basic_salary', 'currency', 'bank_name', 'iban',
    'photo_document_id', 'platform_user_id', 'custom_fields', 'notes', 'source_system', 'source_record_id', 'source_snapshot',
    'termination_date', 'termination_reason'];
  v_patch jsonb;
  v_id uuid;
  v_idem text;
  v_old public.hr_employees;
  v_new public.hr_employees;
  v_found boolean := false;
  v_effective date;
  v_reason text;
  v_flag boolean;
  v_parent uuid;
  v_cursor uuid;
  v_depth integer := 0;
  v_changes text[] := '{}';
  v_constraint text;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'HR:INVALID_VALUE'; end if;
  if lower(coalesce(p_payload->>'action', '')) = 'delete' or coalesce(p_payload->>'delete', '') = 'true' then
    raise exception 'HR:DELETE_NOT_ALLOWED';
  end if;

  -- Only known fields; an empty string means "no value".
  select coalesce(jsonb_object_agg(key, case when jsonb_typeof(value) = 'string' and btrim(value #>> '{}') = '' then 'null'::jsonb else value end), '{}'::jsonb)
    into v_patch from jsonb_each(p_payload) where key = any (c_fields);
  v_idem := nullif(btrim(p_payload->>'idempotency_key'), '');
  v_effective := coalesce(nullif(btrim(p_payload->>'effective_date'), '')::date, public.hr_today());
  v_reason := nullif(btrim(p_payload->>'change_reason'), '');
  v_id := nullif(btrim(p_payload->>'id'), '')::uuid;

  -- A repeated create with the same key returns the first result.
  if v_id is null and v_idem is not null then
    perform pg_advisory_xact_lock(hashtextextended('hr_employee_create:' || v_idem, 0));
    select * into v_old from public.hr_employees where idempotency_key = v_idem;
    if found then
      return jsonb_build_object('employee', public.hr_employee_view(v_old), 'created', false, 'replayed', true, 'changes', '[]'::jsonb);
    end if;
  end if;
  -- A source record saved again updates its row.
  -- A source record that is already here is never overwritten by a later import (a person may have corrected it):
  -- the import is told so and nothing changes.
  if v_id is null and nullif(v_patch->>'source_record_id', '') is not null then
    select * into v_old from public.hr_employees
     where source_system = btrim(v_patch->>'source_system') and source_record_id = btrim(v_patch->>'source_record_id');
    if found then
      return jsonb_build_object('employee', public.hr_employee_view(v_old), 'created', false, 'replayed', true, 'source_exists', true, 'changes', '[]'::jsonb);
    end if;
  end if;

  if v_id is not null then
    select * into v_old from public.hr_employees where id = v_id for update;
    if not found then raise exception 'HR:NOT_FOUND'; end if;
    v_found := true;
    if nullif(btrim(p_payload->>'updated_at'), '') is not null and (p_payload->>'updated_at')::timestamptz <> v_old.updated_at then
      raise exception 'HR:STALE';
    end if;
    if v_patch ? 'status' and (v_patch->>'status') is distinct from v_old.status then raise exception 'HR:STATUS_VIA_ACTION'; end if;
    -- Termination date and reason change only through hr_set_employee_status.
    v_new := jsonb_populate_record(v_old, v_patch - 'termination_date' - 'termination_reason');
  else
    v_new := jsonb_populate_record(null::public.hr_employees, v_patch);
    v_new.id := gen_random_uuid();
    v_new.status := coalesce(v_new.status, 'active');
    v_new.idempotency_key := v_idem;
    v_new.created_at := now();
    v_new.created_by := p_actor;
    -- A record created as terminated (an import of a former employee) may carry its termination date and reason.
    if v_new.status <> 'terminated' then
      v_new.termination_date := null;
      v_new.termination_reason := null;
    else
      v_new.termination_reason := nullif(btrim(v_new.termination_reason), '');
    end if;
  end if;

  -- Normalize.
  v_new.employee_number := nullif(btrim(v_new.employee_number), '');
  v_new.full_name := nullif(regexp_replace(btrim(v_new.full_name), '\s+', ' ', 'g'), '');
  v_new.full_name_ar := nullif(regexp_replace(btrim(v_new.full_name_ar), '\s+', ' ', 'g'), '');
  v_new.employment_category := coalesce(nullif(btrim(v_new.employment_category), ''), 'employee');
  v_new.gender := nullif(lower(btrim(v_new.gender)), '');
  v_new.marital_status := nullif(lower(btrim(v_new.marital_status)), '');
  v_new.id_type := nullif(lower(btrim(v_new.id_type)), '');
  v_new.contract_type := nullif(lower(btrim(v_new.contract_type)), '');
  v_new.nationality := nullif(btrim(v_new.nationality), '');
  v_new.id_number := nullif(btrim(v_new.id_number), '');
  v_new.passport_number := nullif(btrim(v_new.passport_number), '');
  v_new.phone := nullif(btrim(v_new.phone), '');
  v_new.email := nullif(lower(btrim(v_new.email)), '');
  v_new.address := nullif(btrim(v_new.address), '');
  v_new.bank_name := nullif(btrim(v_new.bank_name), '');
  v_new.iban := nullif(upper(regexp_replace(coalesce(v_new.iban, ''), '\s', '', 'g')), '');
  v_new.currency := upper(coalesce(nullif(btrim(v_new.currency), ''), 'SAR'));
  v_new.notes := nullif(btrim(v_new.notes), '');
  v_new.custom_fields := coalesce(v_new.custom_fields, '{}'::jsonb);
  v_new.source_system := nullif(btrim(v_new.source_system), '');
  v_new.source_record_id := nullif(btrim(v_new.source_record_id), '');

  -- Validate values.
  if v_new.full_name is null then raise exception 'HR:NAME_REQUIRED:full_name'; end if;
  if length(v_new.full_name) > 200 then raise exception 'HR:INVALID_VALUE:full_name'; end if;
  if v_new.employment_category not in ('employee', 'volunteer') then raise exception 'HR:INVALID_ENUM:employment_category'; end if;
  if v_new.status not in ('active', 'inactive', 'terminated') then raise exception 'HR:INVALID_ENUM:status'; end if;
  if v_new.gender is not null and v_new.gender not in ('male', 'female') then raise exception 'HR:INVALID_ENUM:gender'; end if;
  if v_new.marital_status is not null and v_new.marital_status not in ('single', 'married', 'divorced', 'widowed') then raise exception 'HR:INVALID_ENUM:marital_status'; end if;
  if v_new.id_type is not null and v_new.id_type not in ('iqama', 'national_id', 'passport', 'other') then raise exception 'HR:INVALID_ENUM:id_type'; end if;
  if v_new.contract_type is not null and v_new.contract_type not in ('fixed_term', 'indefinite', 'part_time', 'temporary', 'internship', 'volunteer', 'other') then
    raise exception 'HR:INVALID_ENUM:contract_type';
  end if;
  if v_new.email is not null and v_new.email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' then raise exception 'HR:INVALID_EMAIL:email'; end if;
  if v_new.iban is not null and v_new.iban !~ '^[A-Z]{2}[0-9]{2}[A-Z0-9]{10,30}$' then raise exception 'HR:INVALID_IBAN:iban'; end if;
  if v_new.currency !~ '^[A-Z]{3}$' then raise exception 'HR:INVALID_VALUE:currency'; end if;
  if v_new.basic_salary is not null and v_new.basic_salary < 0 then raise exception 'HR:INVALID_VALUE:basic_salary'; end if;
  if jsonb_typeof(v_new.custom_fields) <> 'object' then raise exception 'HR:INVALID_VALUE:custom_fields'; end if;
  if v_new.birth_date is not null and v_new.hire_date is not null and v_new.birth_date >= v_new.hire_date then raise exception 'HR:INVALID_DATES:birth_date'; end if;
  if v_new.probation_end is not null and v_new.hire_date is not null and v_new.probation_end < v_new.hire_date then raise exception 'HR:INVALID_DATES:probation_end'; end if;
  if v_new.contract_end is not null and v_new.hire_date is not null and v_new.contract_end < v_new.hire_date then raise exception 'HR:INVALID_DATES:contract_end'; end if;
  if (v_new.source_system is null) <> (v_new.source_record_id is null) then raise exception 'HR:INVALID_VALUE:source_record_id'; end if;

  -- Employee number: given, or the next free number on create. Unique regardless of case.
  if v_new.employee_number is null then
    if v_found then raise exception 'HR:NUMBER_REQUIRED:employee_number'; end if;
    loop
      v_new.employee_number := 'EMP-' || lpad(nextval('public.hr_employee_number_seq')::text, 5, '0');
      exit when not exists (select 1 from public.hr_employees where upper(employee_number) = upper(v_new.employee_number));
    end loop;
  elsif exists (select 1 from public.hr_employees where upper(employee_number) = upper(v_new.employee_number) and id <> v_new.id) then
    raise exception 'HR:DUPLICATE_NUMBER:employee_number';
  end if;

  -- The referenced units are held FOR SHARE for the rest of this transaction: an organization change of one of them
  -- (hr_save_org_unit takes the unit FOR UPDATE) waits for this one, or this one waits and then sees its result.
  perform 1 from public.hr_branches where id = v_new.branch_id for share;
  perform 1 from public.hr_departments where id = v_new.department_id for share;
  perform 1 from public.hr_sections where id = v_new.section_id for share;
  perform 1 from public.hr_job_titles where id = v_new.job_title_id for share;
  perform 1 from public.hr_work_locations where id = v_new.work_location_id for share;
  -- References: they must exist; a new or changed reference must also be active. A department fills in its branch, a
  -- section its department, and they must agree with what was chosen.
  if v_new.department_id is not null then
    select is_active, branch_id into v_flag, v_parent from public.hr_departments where id = v_new.department_id;
    if not found then raise exception 'HR:INVALID_REFERENCE:department_id'; end if;
    if not v_flag and (not v_found or v_new.department_id is distinct from v_old.department_id) then raise exception 'HR:INACTIVE_REFERENCE:department_id'; end if;
    if v_parent is not null then
      if v_new.branch_id is null then v_new.branch_id := v_parent;
      elsif v_new.branch_id <> v_parent then raise exception 'HR:DEPARTMENT_BRANCH_MISMATCH:department_id';
      end if;
    end if;
  end if;
  if v_new.section_id is not null then
    select is_active, department_id into v_flag, v_parent from public.hr_sections where id = v_new.section_id;
    if not found then raise exception 'HR:INVALID_REFERENCE:section_id'; end if;
    if not v_flag and (not v_found or v_new.section_id is distinct from v_old.section_id) then raise exception 'HR:INACTIVE_REFERENCE:section_id'; end if;
    if v_new.department_id is null then raise exception 'HR:SECTION_DEPARTMENT_MISMATCH:section_id';
    elsif v_new.department_id <> v_parent then raise exception 'HR:SECTION_DEPARTMENT_MISMATCH:section_id';
    end if;
  end if;
  if v_new.branch_id is not null then
    select is_active into v_flag from public.hr_branches where id = v_new.branch_id;
    if not found then raise exception 'HR:INVALID_REFERENCE:branch_id'; end if;
    if not v_flag and (not v_found or v_new.branch_id is distinct from v_old.branch_id) then raise exception 'HR:INACTIVE_REFERENCE:branch_id'; end if;
  end if;
  if v_new.job_title_id is not null then
    select is_active into v_flag from public.hr_job_titles where id = v_new.job_title_id;
    if not found then raise exception 'HR:INVALID_REFERENCE:job_title_id'; end if;
    if not v_flag and (not v_found or v_new.job_title_id is distinct from v_old.job_title_id) then raise exception 'HR:INACTIVE_REFERENCE:job_title_id'; end if;
  end if;
  if v_new.work_location_id is not null then
    select is_active into v_flag from public.hr_work_locations where id = v_new.work_location_id;
    if not found then raise exception 'HR:INVALID_REFERENCE:work_location_id'; end if;
    if not v_flag and (not v_found or v_new.work_location_id is distinct from v_old.work_location_id) then raise exception 'HR:INACTIVE_REFERENCE:work_location_id'; end if;
  end if;
  if v_new.manager_id is not null then
    if v_new.manager_id = v_new.id then raise exception 'HR:MANAGER_SELF:manager_id'; end if;
    select status = 'active' into v_flag from public.hr_employees where id = v_new.manager_id;
    if not found then raise exception 'HR:INVALID_REFERENCE:manager_id'; end if;
    if not v_flag and (not v_found or v_new.manager_id is distinct from v_old.manager_id) then raise exception 'HR:INACTIVE_REFERENCE:manager_id'; end if;
    -- No reporting loop: walking up from the new manager must never reach this employee.
    v_cursor := v_new.manager_id;
    while v_cursor is not null and v_depth < 100 loop
      select manager_id into v_cursor from public.hr_employees where id = v_cursor;
      if v_cursor = v_new.id then raise exception 'HR:MANAGER_CYCLE:manager_id'; end if;
      v_depth := v_depth + 1;
    end loop;
  end if;
  if v_new.platform_user_id is not null and (not v_found or v_new.platform_user_id is distinct from v_old.platform_user_id) then
    if not exists (select 1 from public.platform_users where id = v_new.platform_user_id) then raise exception 'HR:INVALID_REFERENCE:platform_user_id'; end if;
    if exists (select 1 from public.hr_employees where platform_user_id = v_new.platform_user_id and id <> v_new.id) then raise exception 'HR:DUPLICATE_LOGIN:platform_user_id'; end if;
  end if;
  if v_new.photo_document_id is not null and (not v_found or v_new.photo_document_id is distinct from v_old.photo_document_id) then
    if not exists (select 1 from public.hr_employee_documents where id = v_new.photo_document_id and employee_id = v_new.id
                    and deleted_at is null and mime_type in ('image/png', 'image/jpeg', 'image/webp')) then
      raise exception 'HR:INVALID_REFERENCE:photo_document_id';
    end if;
  end if;

  if not v_found then
    v_new.updated_at := now();
    v_new.updated_by := p_actor;
    insert into public.hr_employees values (v_new.*);
    insert into public.hr_employee_history (employee_id, change_type, effective_date, before, after, actor, reason)
    values (v_new.id, 'hire', coalesce(v_new.hire_date, v_effective), null,
            jsonb_build_object('employee_number', v_new.employee_number, 'status', v_new.status, 'employment_category', v_new.employment_category,
              'hire_date', v_new.hire_date, 'branch_id', v_new.branch_id, 'department_id', v_new.department_id, 'section_id', v_new.section_id,
              'job_title_id', v_new.job_title_id, 'work_location_id', v_new.work_location_id, 'basic_salary', v_new.basic_salary, 'currency', v_new.currency),
            p_actor, v_reason);
    insert into public.hr_audit (table_name, record_id, action, actor, before, after)
    values ('hr_employees', v_new.id, 'create', p_actor, null, to_jsonb(v_new));
    return jsonb_build_object('employee', public.hr_employee_get(v_new.id), 'created', true, 'replayed', false, 'changes', jsonb_build_array('hire'));
  end if;

  -- Nothing changed: no write, no history, no audit.
  if (to_jsonb(v_new) - 'updated_at' - 'updated_by') = (to_jsonb(v_old) - 'updated_at' - 'updated_by') then
    return jsonb_build_object('employee', public.hr_employee_view(v_old), 'created', false, 'replayed', false, 'changes', '[]'::jsonb);
  end if;

  v_new.updated_at := now();
  v_new.updated_by := p_actor;
  update public.hr_employees set
    employee_number = v_new.employee_number, full_name = v_new.full_name, full_name_ar = v_new.full_name_ar,
    employment_category = v_new.employment_category, gender = v_new.gender, birth_date = v_new.birth_date,
    nationality = v_new.nationality, marital_status = v_new.marital_status, id_type = v_new.id_type, id_number = v_new.id_number,
    id_expiry = v_new.id_expiry, passport_number = v_new.passport_number, passport_expiry = v_new.passport_expiry,
    phone = v_new.phone, email = v_new.email, address = v_new.address, branch_id = v_new.branch_id, department_id = v_new.department_id,
    section_id = v_new.section_id, job_title_id = v_new.job_title_id, work_location_id = v_new.work_location_id,
    manager_id = v_new.manager_id, hire_date = v_new.hire_date, probation_end = v_new.probation_end,
    contract_type = v_new.contract_type, contract_end = v_new.contract_end, basic_salary = v_new.basic_salary,
    currency = v_new.currency, bank_name = v_new.bank_name, iban = v_new.iban, photo_document_id = v_new.photo_document_id,
    platform_user_id = v_new.platform_user_id, custom_fields = v_new.custom_fields, notes = v_new.notes,
    source_system = v_new.source_system, source_record_id = v_new.source_record_id, source_snapshot = v_new.source_snapshot,
    updated_at = v_new.updated_at, updated_by = v_new.updated_by
  where id = v_new.id;

  if (v_new.branch_id, v_new.department_id, v_new.section_id, v_new.work_location_id)
     is distinct from (v_old.branch_id, v_old.department_id, v_old.section_id, v_old.work_location_id) then
    v_changes := v_changes || 'transfer'::text;
    insert into public.hr_employee_history (employee_id, change_type, effective_date, before, after, actor, reason)
    values (v_new.id, 'transfer', v_effective,
            jsonb_build_object('branch_id', v_old.branch_id, 'department_id', v_old.department_id, 'section_id', v_old.section_id, 'work_location_id', v_old.work_location_id),
            jsonb_build_object('branch_id', v_new.branch_id, 'department_id', v_new.department_id, 'section_id', v_new.section_id, 'work_location_id', v_new.work_location_id),
            p_actor, v_reason);
  end if;
  if v_new.job_title_id is distinct from v_old.job_title_id then
    v_changes := v_changes || 'job_change'::text;
    insert into public.hr_employee_history (employee_id, change_type, effective_date, before, after, actor, reason)
    values (v_new.id, 'job_change', v_effective, jsonb_build_object('job_title_id', v_old.job_title_id), jsonb_build_object('job_title_id', v_new.job_title_id), p_actor, v_reason);
  end if;
  if (v_new.basic_salary, v_new.currency) is distinct from (v_old.basic_salary, v_old.currency) then
    v_changes := v_changes || 'salary'::text;
    insert into public.hr_employee_history (employee_id, change_type, effective_date, before, after, actor, reason)
    values (v_new.id, 'salary', v_effective, jsonb_build_object('basic_salary', v_old.basic_salary, 'currency', v_old.currency),
            jsonb_build_object('basic_salary', v_new.basic_salary, 'currency', v_new.currency), p_actor, v_reason);
  end if;
  if v_new.manager_id is distinct from v_old.manager_id then
    v_changes := v_changes || 'manager'::text;
    insert into public.hr_employee_history (employee_id, change_type, effective_date, before, after, actor, reason)
    values (v_new.id, 'manager', v_effective, jsonb_build_object('manager_id', v_old.manager_id), jsonb_build_object('manager_id', v_new.manager_id), p_actor, v_reason);
  end if;
  if (v_new.contract_type, v_new.contract_end) is distinct from (v_old.contract_type, v_old.contract_end) then
    v_changes := v_changes || 'contract'::text;
    insert into public.hr_employee_history (employee_id, change_type, effective_date, before, after, actor, reason)
    values (v_new.id, 'contract', v_effective, jsonb_build_object('contract_type', v_old.contract_type, 'contract_end', v_old.contract_end),
            jsonb_build_object('contract_type', v_new.contract_type, 'contract_end', v_new.contract_end), p_actor, v_reason);
  end if;
  insert into public.hr_audit (table_name, record_id, action, actor, before, after)
  values ('hr_employees', v_new.id, 'update', p_actor, to_jsonb(v_old), to_jsonb(v_new));
  return jsonb_build_object('employee', public.hr_employee_get(v_new.id), 'created', false, 'replayed', false, 'changes', to_jsonb(v_changes));
exception
  when invalid_text_representation or invalid_datetime_format or datetime_field_overflow or numeric_value_out_of_range
       or invalid_parameter_value or string_data_right_truncation then
    raise exception 'HR:INVALID_VALUE';
  when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    raise exception '%', case v_constraint when 'hr_employees_number_uk' then 'HR:DUPLICATE_NUMBER:employee_number'
      when 'hr_employees_platform_user_uk' then 'HR:DUPLICATE_LOGIN:platform_user_id'
      when 'hr_employees_source_uk' then 'HR:DUPLICATE_SOURCE:source_record_id' else 'HR:DUPLICATE' end;
end $$;

-- ====================================================================== hr_set_employee_status
create or replace function public.hr_set_employee_status(p_id uuid, p_status text, p_reason text default null, p_actor uuid default null,
                                                         p_effective_date date default null) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_old public.hr_employees;
  v_reason text := nullif(btrim(p_reason), '');
  v_date date := coalesce(p_effective_date, public.hr_today());
begin
  if p_status is null or p_status not in ('active', 'inactive', 'terminated') then raise exception 'HR:INVALID_ENUM:status'; end if;
  if v_reason is not null and length(v_reason) > 500 then raise exception 'HR:INVALID_VALUE:reason'; end if;
  select * into v_old from public.hr_employees where id = p_id for update;
  if not found then raise exception 'HR:NOT_FOUND'; end if;
  if v_old.status = p_status then
    return jsonb_build_object('employee', public.hr_employee_view(v_old), 'replayed', true);
  end if;
  if p_status = 'terminated' and v_reason is null then raise exception 'HR:REASON_REQUIRED:reason'; end if;
  if p_status = 'terminated' and v_old.hire_date is not null and v_date < v_old.hire_date then raise exception 'HR:INVALID_DATES:effective_date'; end if;
  -- A status change takes effect now: a future date would change today's headcount early.
  if v_date > public.hr_today() then raise exception 'HR:INVALID_DATES:effective_date'; end if;
  -- The referenced units are held FOR SHARE for the rest of this transaction: an organization change of one of them
  -- (hr_save_org_unit takes the unit FOR UPDATE) waits for this one, or this one waits and then sees its result.
  perform 1 from public.hr_branches where id = v_old.branch_id for share;
  perform 1 from public.hr_departments where id = v_old.department_id for share;
  perform 1 from public.hr_sections where id = v_old.section_id for share;
  perform 1 from public.hr_job_titles where id = v_old.job_title_id for share;
  perform 1 from public.hr_work_locations where id = v_old.work_location_id for share;
  -- Back to active only into units that are still active.
  if p_status = 'active' and (
       exists (select 1 from public.hr_branches where id = v_old.branch_id and not is_active)
    or exists (select 1 from public.hr_departments where id = v_old.department_id and not is_active)
    or exists (select 1 from public.hr_sections where id = v_old.section_id and not is_active)
    or exists (select 1 from public.hr_job_titles where id = v_old.job_title_id and not is_active)
    or exists (select 1 from public.hr_work_locations where id = v_old.work_location_id and not is_active)) then
    raise exception 'HR:INACTIVE_REFERENCE';
  end if;
  if p_status = 'active' and (
       exists (select 1 from public.hr_departments where id = v_old.department_id and branch_id is distinct from v_old.branch_id)
    or exists (select 1 from public.hr_sections where id = v_old.section_id and department_id is distinct from v_old.department_id)) then
    raise exception 'HR:INVALID_REFERENCE:department_id';
  end if;

  update public.hr_employees set
    status = p_status,
    termination_date = case when p_status = 'terminated' then v_date else null end,
    termination_reason = case when p_status = 'terminated' then v_reason else null end,
    updated_at = now(), updated_by = p_actor
  where id = p_id;
  insert into public.hr_employee_history (employee_id, change_type, effective_date, before, after, actor, reason)
  values (p_id, 'status', v_date,
          jsonb_build_object('status', v_old.status, 'termination_date', v_old.termination_date, 'termination_reason', v_old.termination_reason),
          (select jsonb_build_object('status', status, 'termination_date', termination_date, 'termination_reason', termination_reason) from public.hr_employees where id = p_id),
          p_actor, v_reason);
  insert into public.hr_audit (table_name, record_id, action, actor, before, after)
  values ('hr_employees', p_id, 'status', p_actor, to_jsonb(v_old), (select to_jsonb(e) from public.hr_employees e where e.id = p_id));
  return jsonb_build_object('employee', public.hr_employee_get(p_id), 'replayed', false);
end $$;

-- ====================================================================== organization writes
create or replace function public.hr_save_org_unit(p_kind text, p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_table text;
  v_parent text;
  v_parent_table text;
  v_id uuid;
  v_old jsonb;
  v_row jsonb;
  v_name text;
  v_name_ar text;
  v_code text;
  v_active boolean;
  v_parent_id uuid;
  v_parent_active boolean;
  v_src_sys text;
  v_src_id text;
  v_snapshot jsonb;
  v_in_use boolean;
  v_action text;
  v_constraint text;
begin
  v_table := case p_kind when 'branch' then 'hr_branches' when 'department' then 'hr_departments' when 'section' then 'hr_sections'
               when 'job_title' then 'hr_job_titles' when 'work_location' then 'hr_work_locations' when 'team' then 'hr_teams' end;
  if v_table is null then raise exception 'HR:INVALID_KIND'; end if;
  v_parent := case p_kind when 'department' then 'branch_id' when 'section' then 'department_id' when 'team' then 'department_id' end;
  v_parent_table := case p_kind when 'department' then 'hr_branches' when 'section' then 'hr_departments' when 'team' then 'hr_departments' end;
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'HR:INVALID_VALUE'; end if;

  v_id := nullif(btrim(p_payload->>'id'), '')::uuid;
  v_src_sys := nullif(btrim(p_payload->>'source_system'), '');
  v_src_id := nullif(btrim(p_payload->>'source_record_id'), '');
  if (v_src_sys is null) <> (v_src_id is null) then raise exception 'HR:INVALID_VALUE:source_record_id'; end if;
  if v_id is null and v_src_id is not null then
    execute format('select to_jsonb(t) from public.%I t where source_system = $1 and source_record_id = $2', v_table) into v_old using v_src_sys, v_src_id;
    if v_old is not null then
      return jsonb_build_object('kind', p_kind, 'unit', v_old - 'source_snapshot', 'created', false, 'changed', false, 'source_exists', true);
    end if;
  end if;
  if v_id is not null then
    execute format('select to_jsonb(t) from public.%I t where t.id = $1 for update', v_table) into v_old using v_id;
    if v_old is null then raise exception 'HR:NOT_FOUND'; end if;
    if nullif(btrim(p_payload->>'updated_at'), '') is not null and (p_payload->>'updated_at')::timestamptz <> (v_old->>'updated_at')::timestamptz then
      raise exception 'HR:STALE';
    end if;
  end if;

  -- A key in the payload replaces the stored value; a missing key keeps it.
  v_name := nullif(regexp_replace(btrim(case when p_payload ? 'name' then p_payload->>'name' else v_old->>'name' end), '\s+', ' ', 'g'), '');
  v_name_ar := nullif(btrim(case when p_payload ? 'name_ar' then p_payload->>'name_ar' else v_old->>'name_ar' end), '');
  v_code := nullif(btrim(case when p_payload ? 'code' then p_payload->>'code' else v_old->>'code' end), '');
  v_active := case when p_payload ? 'is_active' and p_payload->'is_active' <> 'null'::jsonb then (p_payload->>'is_active')::boolean
                   else coalesce((v_old->>'is_active')::boolean, true) end;
  v_snapshot := case when p_payload ? 'source_snapshot' then p_payload->'source_snapshot' else v_old->'source_snapshot' end;
  if v_old is not null then
    v_src_sys := coalesce(v_src_sys, v_old->>'source_system');
    v_src_id := coalesce(v_src_id, v_old->>'source_record_id');
  end if;
  if v_parent is not null then
    v_parent_id := case when p_payload ? v_parent then nullif(btrim(p_payload->>v_parent), '')::uuid else (v_old->>v_parent)::uuid end;
  end if;

  if v_name is null then raise exception 'HR:NAME_REQUIRED:name'; end if;
  if length(v_name) > 200 then raise exception 'HR:INVALID_VALUE:name'; end if;
  if v_name_ar is not null and length(v_name_ar) > 200 then raise exception 'HR:INVALID_VALUE:name_ar'; end if;
  if v_code is not null and length(v_code) > 40 then raise exception 'HR:INVALID_VALUE:code'; end if;
  if p_kind = 'section' and v_parent_id is null then raise exception 'HR:PARENT_REQUIRED:department_id'; end if;
  if v_parent_id is not null then
    execute format('select is_active from public.%I where id = $1', v_parent_table) into v_parent_active using v_parent_id;
    if v_parent_active is null then raise exception 'HR:INVALID_REFERENCE:%', v_parent; end if;
    if not v_parent_active and v_active and (v_old is null or v_parent_id is distinct from (v_old->>v_parent)::uuid or not (v_old->>'is_active')::boolean) then
      raise exception 'HR:INACTIVE_REFERENCE:%', v_parent;
    end if;
  end if;
  if v_code is not null then
    execute format('select exists (select 1 from public.%I where upper(code) = upper($1) and id is distinct from $2)', v_table) into v_in_use using v_code, v_id;
    if v_in_use then raise exception 'HR:DUPLICATE_CODE:code'; end if;
  end if;

  -- Moving a unit with active employees under another parent would leave their branch / department inconsistent.
  if v_old is not null and v_parent is not null and v_parent_id is distinct from nullif(v_old->>v_parent, '')::uuid then
    v_in_use := case p_kind
      when 'department' then exists (select 1 from public.hr_employees where department_id = v_id and status = 'active')
      when 'section' then exists (select 1 from public.hr_employees where section_id = v_id and status = 'active')
      else false end;
    if v_in_use then raise exception 'HR:UNIT_IN_USE'; end if;
  end if;

  -- Deactivating: refused while active employees or active child units still point at the unit.
  if v_old is not null and (v_old->>'is_active')::boolean and not v_active then
    v_in_use := case p_kind
      when 'branch' then exists (select 1 from public.hr_employees where branch_id = v_id and status = 'active')
                      or exists (select 1 from public.hr_departments where branch_id = v_id and is_active)
      when 'department' then exists (select 1 from public.hr_employees where department_id = v_id and status = 'active')
                      or exists (select 1 from public.hr_sections where department_id = v_id and is_active)
                      or exists (select 1 from public.hr_teams where department_id = v_id and is_active)
      when 'section' then exists (select 1 from public.hr_employees where section_id = v_id and status = 'active')
      when 'job_title' then exists (select 1 from public.hr_employees where job_title_id = v_id and status = 'active')
      when 'work_location' then exists (select 1 from public.hr_employees where work_location_id = v_id and status = 'active')
      else false end;
    if v_in_use then raise exception 'HR:UNIT_IN_USE'; end if;
  end if;

  if v_old is null then
    execute format('insert into public.%I as t (name, name_ar, code, is_active, source_system, source_record_id, source_snapshot, created_by, updated_by%s)
                    values ($1, $2, $3, $4, $5, $6, $7, $8, $8%s) returning to_jsonb(t)',
                   v_table, case when v_parent is not null then ', ' || quote_ident(v_parent) else '' end, case when v_parent is not null then ', $9' else '' end)
      into v_row using v_name, v_name_ar, v_code, v_active, v_src_sys, v_src_id, v_snapshot, p_actor, v_parent_id;
    v_action := 'create';
  else
    -- Nothing changed: no write, no audit.
    if (v_name, v_name_ar, v_code, v_active, v_src_sys, v_src_id, v_snapshot)
       is not distinct from (v_old->>'name', v_old->>'name_ar', v_old->>'code', (v_old->>'is_active')::boolean, v_old->>'source_system',
                             v_old->>'source_record_id', v_old->'source_snapshot')
       and (v_parent is null or v_parent_id is not distinct from (v_old->>v_parent)::uuid) then
      return jsonb_build_object('kind', p_kind, 'unit', v_old - 'source_snapshot', 'created', false, 'changed', false);
    end if;
    execute format('update public.%I as t set name = $2, name_ar = $3, code = $4, is_active = $5, source_system = $6, source_record_id = $7,
                    source_snapshot = $8, updated_at = now(), updated_by = $9%s where t.id = $1 returning to_jsonb(t)',
                   v_table, case when v_parent is not null then ', ' || quote_ident(v_parent) || ' = $10' else '' end)
      into v_row using v_id, v_name, v_name_ar, v_code, v_active, v_src_sys, v_src_id, v_snapshot, p_actor, v_parent_id;
    v_action := case when (v_old->>'is_active')::boolean and not v_active then 'deactivate'
                     when not (v_old->>'is_active')::boolean and v_active then 'activate' else 'update' end;
  end if;
  insert into public.hr_audit (table_name, record_id, action, actor, before, after)
  values (v_table, (v_row->>'id')::uuid, v_action, p_actor, v_old, v_row);
  return jsonb_build_object('kind', p_kind, 'unit', v_row - 'source_snapshot', 'created', v_old is null, 'changed', true);
exception
  when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then raise exception 'HR:INVALID_VALUE';
  when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    raise exception '%', case when v_constraint like '%_code_uk' then 'HR:DUPLICATE_CODE:code'
                              when v_constraint like '%_source_uk' then 'HR:DUPLICATE_SOURCE:source_record_id' else 'HR:DUPLICATE' end;
end $$;

-- Replaces a team's members. p_members: [{"employee_id": "<uuid>", "role": "member" | "lead"}], at most one lead.
create or replace function public.hr_set_team_members(p_team_id uuid, p_members jsonb, p_actor uuid default null) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_before jsonb;
  v_after jsonb;
  v_member jsonb;
  v_employee uuid;
  v_role text;
begin
  if p_members is null or jsonb_typeof(p_members) <> 'array' then raise exception 'HR:INVALID_VALUE:members'; end if;
  perform 1 from public.hr_teams where id = p_team_id for update;
  if not found then raise exception 'HR:NOT_FOUND'; end if;
  if (select count(*) from jsonb_array_elements(p_members) m where coalesce(m->>'role', 'member') = 'lead') > 1 then raise exception 'HR:ONE_LEAD:members'; end if;
  if (select count(distinct m->>'employee_id') from jsonb_array_elements(p_members) m) <> jsonb_array_length(p_members) then raise exception 'HR:DUPLICATE_MEMBER:members'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('employee_id', employee_id, 'role', role) order by employee_id), '[]'::jsonb) into v_before
    from public.hr_team_members where team_id = p_team_id;

  delete from public.hr_team_members where team_id = p_team_id;
  for v_member in select value from jsonb_array_elements(p_members) loop
    v_employee := nullif(btrim(v_member->>'employee_id'), '')::uuid;
    v_role := coalesce(nullif(btrim(v_member->>'role'), ''), 'member');
    if v_role not in ('member', 'lead') then raise exception 'HR:INVALID_ENUM:role'; end if;
    if v_employee is null or not exists (select 1 from public.hr_employees where id = v_employee) then raise exception 'HR:INVALID_REFERENCE:employee_id'; end if;
    insert into public.hr_team_members (team_id, employee_id, role, added_by) values (p_team_id, v_employee, v_role, p_actor);
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object('employee_id', employee_id, 'role', role) order by employee_id), '[]'::jsonb) into v_after
    from public.hr_team_members where team_id = p_team_id;
  if v_after is distinct from v_before then
    insert into public.hr_audit (table_name, record_id, action, actor, before, after)
    values ('hr_teams', p_team_id, 'members', p_actor, jsonb_build_object('members', v_before), jsonb_build_object('members', v_after));
  end if;
  return jsonb_build_object('team_id', p_team_id, 'members', v_after, 'changed', v_after is distinct from v_before);
exception
  when invalid_text_representation then raise exception 'HR:INVALID_REFERENCE:employee_id';
end $$;

-- ====================================================================== organization reads
-- The units of one kind with their parent's name and how many active employees point at each (teams: their members).
create or replace function public.hr_org_units(p_kind text) returns jsonb
language plpgsql stable set search_path = public as $$
begin
  return case p_kind
    when 'branch' then (select coalesce(jsonb_agg((to_jsonb(u) - 'source_snapshot') || jsonb_build_object(
        'active_employees', (select count(*) from public.hr_employees e where e.branch_id = u.id and e.status = 'active'),
        'active_departments', (select count(*) from public.hr_departments d where d.branch_id = u.id and d.is_active))
        order by u.is_active desc, lower(u.name)), '[]'::jsonb) from public.hr_branches u)
    when 'department' then (select coalesce(jsonb_agg((to_jsonb(u) - 'source_snapshot') || jsonb_build_object('parent_name', p.name, 'parent_name_ar', p.name_ar,
        'active_employees', (select count(*) from public.hr_employees e where e.department_id = u.id and e.status = 'active'))
        order by u.is_active desc, lower(u.name)), '[]'::jsonb) from public.hr_departments u left join public.hr_branches p on p.id = u.branch_id)
    when 'section' then (select coalesce(jsonb_agg((to_jsonb(u) - 'source_snapshot') || jsonb_build_object('parent_name', p.name, 'parent_name_ar', p.name_ar,
        'active_employees', (select count(*) from public.hr_employees e where e.section_id = u.id and e.status = 'active'))
        order by u.is_active desc, lower(u.name)), '[]'::jsonb) from public.hr_sections u left join public.hr_departments p on p.id = u.department_id)
    when 'job_title' then (select coalesce(jsonb_agg((to_jsonb(u) - 'source_snapshot') || jsonb_build_object(
        'active_employees', (select count(*) from public.hr_employees e where e.job_title_id = u.id and e.status = 'active'))
        order by u.is_active desc, lower(u.name)), '[]'::jsonb) from public.hr_job_titles u)
    when 'work_location' then (select coalesce(jsonb_agg((to_jsonb(u) - 'source_snapshot') || jsonb_build_object(
        'active_employees', (select count(*) from public.hr_employees e where e.work_location_id = u.id and e.status = 'active'))
        order by u.is_active desc, lower(u.name)), '[]'::jsonb) from public.hr_work_locations u)
    when 'team' then (select coalesce(jsonb_agg((to_jsonb(u) - 'source_snapshot') || jsonb_build_object('parent_name', p.name, 'parent_name_ar', p.name_ar,
        'members', (select coalesce(jsonb_agg(jsonb_build_object('employee_id', e.id, 'full_name', e.full_name, 'full_name_ar', e.full_name_ar,
                      'employee_number', e.employee_number, 'status', e.status, 'role', m.role) order by (m.role = 'lead') desc, lower(e.full_name)), '[]'::jsonb)
                    from public.hr_team_members m join public.hr_employees e on e.id = m.employee_id where m.team_id = u.id))
        order by u.is_active desc, lower(u.name)), '[]'::jsonb) from public.hr_teams u left join public.hr_departments p on p.id = u.department_id)
  end;
end $$;

-- Every unit in short form, for pickers and filters (inactive ones flagged, so an employee's old unit still shows).
create or replace function public.hr_lookups() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'branches', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'name_ar', name_ar, 'is_active', is_active) order by lower(name)), '[]'::jsonb) from public.hr_branches),
    'departments', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'name_ar', name_ar, 'is_active', is_active, 'branch_id', branch_id) order by lower(name)), '[]'::jsonb) from public.hr_departments),
    'sections', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'name_ar', name_ar, 'is_active', is_active, 'department_id', department_id) order by lower(name)), '[]'::jsonb) from public.hr_sections),
    'job_titles', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'name_ar', name_ar, 'is_active', is_active) order by lower(name)), '[]'::jsonb) from public.hr_job_titles),
    'work_locations', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'name_ar', name_ar, 'is_active', is_active) order by lower(name)), '[]'::jsonb) from public.hr_work_locations),
    'teams', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'code', code, 'name', name, 'name_ar', name_ar, 'is_active', is_active, 'department_id', department_id) order by lower(name)), '[]'::jsonb) from public.hr_teams));
$$;

-- ====================================================================== employee list
-- p_filters: q, status (active | inactive | terminated | not_active | all; default active), category, branch_id,
-- department_id, section_id, work_location_id, job_title_id, sort (name | number | hire_date | department | status |
-- created), dir (asc | desc), page (1-based), page_size (1-500; export: true allows up to 10000).
create or replace function public.hr_employee_list(p_filters jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_q text := nullif(btrim(f->>'q'), '');
  v_like text;
  v_status text := coalesce(nullif(f->>'status', ''), 'active');
  v_category text := nullif(f->>'category', '');
  v_branch uuid;
  v_department uuid;
  v_section uuid;
  v_location uuid;
  v_job uuid;
  v_sort text := coalesce(nullif(f->>'sort', ''), 'name');
  v_desc boolean := lower(coalesce(f->>'dir', '')) = 'desc';
  v_page integer;
  v_size integer;
  v_total bigint;
  v_rows jsonb;
begin
  -- Casts here, not in DECLARE, so a malformed filter becomes HR:INVALID_VALUE instead of a raw database error.
  v_branch := nullif(f->>'branch_id', '')::uuid;
  v_department := nullif(f->>'department_id', '')::uuid;
  v_section := nullif(f->>'section_id', '')::uuid;
  v_location := nullif(f->>'work_location_id', '')::uuid;
  v_job := nullif(f->>'job_title_id', '')::uuid;
  v_page := greatest(coalesce(nullif(f->>'page', '')::integer, 1), 1);
  v_size := least(greatest(coalesce(nullif(f->>'page_size', '')::integer, 25), 1), case when coalesce(f->>'export', '') = 'true' then 10000 else 500 end);
  if v_status not in ('active', 'inactive', 'terminated', 'not_active', 'all') then raise exception 'HR:INVALID_ENUM:status'; end if;
  if v_category is not null and v_category not in ('employee', 'volunteer') then raise exception 'HR:INVALID_ENUM:category'; end if;
  if v_sort not in ('name', 'number', 'hire_date', 'department', 'status', 'created') then raise exception 'HR:INVALID_ENUM:sort'; end if;
  v_like := case when v_q is null then null else '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;

  with m as (
    select e.* from public.hr_employees e
     where (v_status = 'all' or (v_status = 'not_active' and e.status <> 'active') or e.status = v_status)
       and (v_category is null or e.employment_category = v_category)
       and (v_branch is null or e.branch_id = v_branch)
       and (v_department is null or e.department_id = v_department)
       and (v_section is null or e.section_id = v_section)
       and (v_location is null or e.work_location_id = v_location)
       and (v_job is null or e.job_title_id = v_job)
       and (v_like is null or e.full_name ilike v_like or coalesce(e.full_name_ar, '') ilike v_like or e.employee_number ilike v_like
            or coalesce(e.email, '') ilike v_like or coalesce(e.phone, '') ilike v_like)
  ), o as (
    select m.id, row_number() over (order by
      case when v_sort = 'name' and not v_desc then lower(m.full_name) end asc,
      case when v_sort = 'name' and v_desc then lower(m.full_name) end desc,
      case when v_sort = 'number' and not v_desc then upper(m.employee_number) end asc,
      case when v_sort = 'number' and v_desc then upper(m.employee_number) end desc,
      case when v_sort = 'hire_date' and not v_desc then m.hire_date end asc nulls last,
      case when v_sort = 'hire_date' and v_desc then m.hire_date end desc nulls last,
      case when v_sort = 'department' and not v_desc then (select lower(d.name) from public.hr_departments d where d.id = m.department_id) end asc nulls last,
      case when v_sort = 'department' and v_desc then (select lower(d.name) from public.hr_departments d where d.id = m.department_id) end desc nulls last,
      case when v_sort = 'status' and not v_desc then m.status end asc,
      case when v_sort = 'status' and v_desc then m.status end desc,
      case when v_sort = 'created' and not v_desc then m.created_at end asc,
      case when v_sort = 'created' and v_desc then m.created_at end desc,
      lower(m.full_name), m.id) rn
    from m
  ), pg as (
    select o.id, o.rn from o order by o.rn limit v_size offset (v_page - 1) * v_size
  )
  select (select count(*) from m),
         coalesce((select jsonb_agg(public.hr_employee_view(e) - 'source_snapshot' - 'custom_fields' - 'notes' order by pg.rn)
                     from pg join public.hr_employees e on e.id = pg.id), '[]'::jsonb)
    into v_total, v_rows;
  return jsonb_build_object('total', v_total, 'page', v_page, 'page_size', v_size, 'rows', v_rows);
exception
  when invalid_text_representation then raise exception 'HR:INVALID_VALUE';
end $$;

-- ====================================================================== documents
create or replace function public.hr_document_json(d public.hr_employee_documents) returns jsonb
language sql stable set search_path = public as $$
  select (to_jsonb(d) - 'content' - 'idempotency_key' - 'source_snapshot') || jsonb_build_object('has_file', d.content is not null,
    'employee_name', e.full_name, 'employee_name_ar', e.full_name_ar, 'employee_number', e.employee_number, 'employee_status', e.status,
    'days_to_expiry', case when d.expiry_date is null then null else d.expiry_date - public.hr_today() end)
  from (select 1) one left join public.hr_employees e on e.id = d.employee_id;
$$;

create or replace function public.hr_save_document(p_payload jsonb, p_actor uuid default null, p_allow_identity boolean default false) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_id uuid;
  v_idem text;
  v_old public.hr_employee_documents;
  v_new public.hr_employee_documents;
  v_found boolean := false;
  v_patch jsonb;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'HR:INVALID_VALUE'; end if;
  select coalesce(jsonb_object_agg(key, case when jsonb_typeof(value) = 'string' and btrim(value #>> '{}') = '' then 'null'::jsonb else value end), '{}'::jsonb)
    into v_patch from jsonb_each(p_payload)
   where key = any (array['employee_id', 'doc_type', 'title', 'number', 'issue_date', 'expiry_date', 'note', 'storage_path',
                          'source_system', 'source_record_id', 'source_snapshot']);
  v_id := nullif(btrim(p_payload->>'id'), '')::uuid;
  v_idem := nullif(btrim(p_payload->>'idempotency_key'), '');
  if v_id is null and v_idem is not null then
    perform pg_advisory_xact_lock(hashtextextended('hr_document_create:' || v_idem, 0));
    select * into v_old from public.hr_employee_documents where idempotency_key = v_idem;
    if found then return jsonb_build_object('document', public.hr_document_json(v_old), 'created', false, 'replayed', true); end if;
  end if;
  if v_id is null and nullif(v_patch->>'source_record_id', '') is not null then
    select * into v_old from public.hr_employee_documents
     where source_system = btrim(v_patch->>'source_system') and source_record_id = btrim(v_patch->>'source_record_id');
    if found then return jsonb_build_object('document', public.hr_document_json(v_old), 'created', false, 'replayed', true, 'source_exists', true); end if;
  end if;
  if v_id is not null then
    select * into v_old from public.hr_employee_documents where id = v_id and deleted_at is null for update;
    if not found then raise exception 'HR:NOT_FOUND'; end if;
    v_found := true;
    if nullif(btrim(p_payload->>'updated_at'), '') is not null and (p_payload->>'updated_at')::timestamptz <> v_old.updated_at then raise exception 'HR:STALE'; end if;
    v_new := jsonb_populate_record(v_old, v_patch);
  else
    v_new := jsonb_populate_record(null::public.hr_employee_documents, v_patch);
    v_new.id := gen_random_uuid();
    v_new.idempotency_key := v_idem;
    v_new.created_at := now();
    v_new.created_by := p_actor;
  end if;

  v_new.doc_type := nullif(lower(btrim(v_new.doc_type)), '');
  -- Identity documents (and turning a document into or out of one) need identity access; checked here, after the row
  -- lock, so a concurrent change of type cannot slip between the check and the write.
  if not coalesce(p_allow_identity, false)
     and (coalesce(v_old.doc_type, '') in ('iqama', 'national_id', 'passport', 'visa', 'work_permit') or coalesce(v_new.doc_type, '') in ('iqama', 'national_id', 'passport', 'visa', 'work_permit')) then
    raise exception 'HR:FORBIDDEN';
  end if;
  v_new.title := nullif(regexp_replace(btrim(v_new.title), '\s+', ' ', 'g'), '');
  v_new.number := nullif(btrim(v_new.number), '');
  v_new.note := nullif(btrim(v_new.note), '');
  v_new.storage_path := nullif(btrim(v_new.storage_path), '');
  v_new.source_system := nullif(btrim(v_new.source_system), '');
  v_new.source_record_id := nullif(btrim(v_new.source_record_id), '');
  if v_new.doc_type is null or v_new.doc_type not in ('iqama', 'national_id', 'passport', 'visa', 'work_permit', 'contract', 'certificate',
       'license', 'medical', 'insurance', 'photo', 'company_registration', 'other') then raise exception 'HR:INVALID_ENUM:doc_type'; end if;
  if v_new.title is null then raise exception 'HR:NAME_REQUIRED:title'; end if;
  if length(v_new.title) > 200 then raise exception 'HR:INVALID_VALUE:title'; end if;
  if v_new.number is not null and length(v_new.number) > 80 then raise exception 'HR:INVALID_VALUE:number'; end if;
  if v_new.note is not null and length(v_new.note) > 500 then raise exception 'HR:INVALID_VALUE:note'; end if;
  if v_new.expiry_date is not null and v_new.issue_date is not null and v_new.expiry_date < v_new.issue_date then raise exception 'HR:INVALID_DATES:expiry_date'; end if;
  if (v_new.source_system is null) <> (v_new.source_record_id is null) then raise exception 'HR:INVALID_VALUE:source_record_id'; end if;
  if v_new.employee_id is not null and not exists (select 1 from public.hr_employees where id = v_new.employee_id) then raise exception 'HR:INVALID_REFERENCE:employee_id'; end if;
  -- A document that is an employee's photo stays with that employee.
  if v_found and v_new.employee_id is distinct from v_old.employee_id
     and exists (select 1 from public.hr_employees where photo_document_id = v_new.id) then raise exception 'HR:PHOTO_IN_USE:employee_id'; end if;

  if not v_found then
    v_new.updated_at := now();
    v_new.updated_by := p_actor;
    insert into public.hr_employee_documents values (v_new.*);
    insert into public.hr_audit (table_name, record_id, action, actor, before, after)
    values ('hr_employee_documents', v_new.id, 'create', p_actor, null, to_jsonb(v_new) - 'content');
    return jsonb_build_object('document', public.hr_document_json(v_new), 'created', true, 'replayed', false);
  end if;
  if (to_jsonb(v_new) - 'updated_at' - 'updated_by') = (to_jsonb(v_old) - 'updated_at' - 'updated_by') then
    return jsonb_build_object('document', public.hr_document_json(v_old), 'created', false, 'replayed', false);
  end if;
  update public.hr_employee_documents set employee_id = v_new.employee_id, doc_type = v_new.doc_type, title = v_new.title, number = v_new.number,
    issue_date = v_new.issue_date, expiry_date = v_new.expiry_date, note = v_new.note, storage_path = v_new.storage_path,
    source_system = v_new.source_system, source_record_id = v_new.source_record_id, source_snapshot = v_new.source_snapshot,
    updated_at = now(), updated_by = p_actor
  where id = v_new.id returning * into v_new;
  insert into public.hr_audit (table_name, record_id, action, actor, before, after)
  values ('hr_employee_documents', v_new.id, 'update', p_actor, to_jsonb(v_old) - 'content', to_jsonb(v_new) - 'content');
  return jsonb_build_object('document', public.hr_document_json(v_new), 'created', false, 'replayed', false);
exception
  when invalid_text_representation or invalid_datetime_format or datetime_field_overflow then raise exception 'HR:INVALID_VALUE';
end $$;

-- Stores (or replaces) the file of a document. Same limits as acc_attachment_add (v16); the database hashes what it stores.
create or replace function public.hr_document_attach(p_id uuid, p_file_name text, p_content_type text, p_content_base64 text,
                                                     p_actor uuid default null, p_allow_replace boolean default false,
                                                     p_allow_identity boolean default false) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_name text := nullif(btrim(p_file_name), '');
  v_content bytea;
  v_sha text;
  v_old public.hr_employee_documents;
  v_new public.hr_employee_documents;
begin
  if v_name is null or length(v_name) > 200 or v_name ~ '[/\\[:cntrl:]]' then raise exception 'HR:INVALID_FILE_NAME'; end if;
  if p_content_type is null or p_content_type not in ('application/pdf', 'image/png', 'image/jpeg', 'image/webp',
       'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
       'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/csv', 'text/plain') then
    raise exception 'HR:FILE_TYPE_NOT_ALLOWED';
  end if;
  begin
    v_content := decode(coalesce(p_content_base64, ''), 'base64');
  exception when others then raise exception 'HR:INVALID_FILE';
  end;
  if octet_length(v_content) = 0 then raise exception 'HR:FILE_EMPTY'; end if;
  if octet_length(v_content) > 4194304 then raise exception 'HR:FILE_TOO_LARGE'; end if;
  v_sha := encode(sha256(v_content), 'hex');
  select * into v_old from public.hr_employee_documents where id = p_id and deleted_at is null for update;
  if not found then raise exception 'HR:NOT_FOUND'; end if;
  -- Under the row lock: replacing a file needs the replace right, an identity document needs identity access.
  if v_old.doc_type in ('iqama', 'national_id', 'passport', 'visa', 'work_permit') and not coalesce(p_allow_identity, false) then raise exception 'HR:FORBIDDEN'; end if;
  if v_old.sha256 is not null and v_old.sha256 <> v_sha and not coalesce(p_allow_replace, false) then raise exception 'HR:FORBIDDEN'; end if;
  if v_old.sha256 = v_sha then return jsonb_build_object('document', public.hr_document_json(v_old), 'replayed', true); end if;
  -- An employee's photo must stay an image.
  if p_content_type not in ('image/png', 'image/jpeg', 'image/webp') and exists (select 1 from public.hr_employees where photo_document_id = p_id) then
    raise exception 'HR:PHOTO_IN_USE';
  end if;
  update public.hr_employee_documents set content = v_content, file_name = v_name, mime_type = p_content_type,
    bytes = octet_length(v_content), sha256 = v_sha, updated_at = now(), updated_by = p_actor
  where id = p_id returning * into v_new;
  insert into public.hr_audit (table_name, record_id, action, actor, before, after)
  values ('hr_employee_documents', p_id, 'file_upload', p_actor,
          jsonb_build_object('file_name', v_old.file_name, 'mime_type', v_old.mime_type, 'bytes', v_old.bytes, 'sha256', v_old.sha256),
          jsonb_build_object('file_name', v_new.file_name, 'mime_type', v_new.mime_type, 'bytes', v_new.bytes, 'sha256', v_new.sha256));
  return jsonb_build_object('document', public.hr_document_json(v_new), 'replayed', false);
end $$;

-- The file of one live document, base64 (PostgREST carries JSON). Null when there is no file.
create or replace function public.hr_document_content(p_id uuid) returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object('id', d.id, 'employee_id', d.employee_id, 'doc_type', d.doc_type, 'file_name', d.file_name,
                            'content_type', d.mime_type, 'byte_size', d.bytes, 'sha256', d.sha256, 'content_base64', encode(d.content, 'base64'))
    from public.hr_employee_documents d where d.id = p_id and d.deleted_at is null and d.content is not null;
$$;

-- Archive (soft delete). The row and its file stay; an employee photo pointing at it is unlinked.
create or replace function public.hr_document_delete(p_id uuid, p_actor uuid default null) returns jsonb
language plpgsql set search_path = public as $$
declare
  v_row public.hr_employee_documents;
  v_unlinked uuid;
begin
  select * into v_row from public.hr_employee_documents where id = p_id for update;
  if not found then raise exception 'HR:NOT_FOUND'; end if;
  if v_row.deleted_at is not null then return jsonb_build_object('id', p_id, 'replayed', true); end if;
  update public.hr_employee_documents set deleted_at = now(), deleted_by = p_actor where id = p_id;
  update public.hr_employees set photo_document_id = null, updated_at = now(), updated_by = p_actor where photo_document_id = p_id returning id into v_unlinked;
  insert into public.hr_audit (table_name, record_id, action, actor, before, after)
  values ('hr_employee_documents', p_id, 'archive', p_actor, to_jsonb(v_row) - 'content',
          jsonb_build_object('deleted_at', now(), 'photo_unlinked_from', v_unlinked));
  return jsonb_build_object('id', p_id, 'replayed', false);
end $$;

-- p_filters: employee_id, scope (all | company | employee), doc_type, q, expiry (expired | 30 | 60 | 90 | none),
-- active_only (true: employee documents of active employees and company documents), page, page_size (1-200).
create or replace function public.hr_document_list(p_filters jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_employee uuid;
  v_scope text := coalesce(nullif(f->>'scope', ''), 'all');
  v_type text := nullif(f->>'doc_type', '');
  v_q text := nullif(btrim(f->>'q'), '');
  v_like text;
  v_expiry text := nullif(f->>'expiry', '');
  v_active_only boolean := coalesce(f->>'active_only', '') = 'true';
  v_page integer;
  v_size integer;
  v_total bigint;
  v_rows jsonb;
begin
  v_employee := nullif(f->>'employee_id', '')::uuid;
  v_page := greatest(coalesce(nullif(f->>'page', '')::integer, 1), 1);
  v_size := least(greatest(coalesce(nullif(f->>'page_size', '')::integer, 25), 1), 200);
  if v_scope not in ('all', 'company', 'employee') then raise exception 'HR:INVALID_ENUM:scope'; end if;
  if v_expiry is not null and v_expiry not in ('expired', '30', '60', '90', 'none') then raise exception 'HR:INVALID_ENUM:expiry'; end if;
  v_like := case when v_q is null then null else '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%' end;
  with m as (
    select d.* from public.hr_employee_documents d left join public.hr_employees e on e.id = d.employee_id
     where d.deleted_at is null
       and (v_employee is null or d.employee_id = v_employee)
       and (v_scope = 'all' or (v_scope = 'company' and d.employee_id is null) or (v_scope = 'employee' and d.employee_id is not null))
       and (v_type is null or d.doc_type = v_type)
       and (not v_active_only or d.employee_id is null or e.status = 'active')
       and (v_expiry is null
            or (v_expiry = 'expired' and d.expiry_date < public.hr_today())
            or (v_expiry = 'none' and d.expiry_date is null)
            or (v_expiry in ('30', '60', '90') and d.expiry_date between public.hr_today() and public.hr_today() + v_expiry::integer))
       and (v_like is null or d.title ilike v_like or ((coalesce((f->>'include_numbers')::boolean, false) or d.doc_type not in ('iqama', 'national_id', 'passport', 'visa', 'work_permit')) and coalesce(d.number, '') ilike v_like) or coalesce(e.full_name, '') ilike v_like
            or coalesce(e.full_name_ar, '') ilike v_like or coalesce(e.employee_number, '') ilike v_like)
  ), pg as (
    select m.id, row_number() over (order by case when v_expiry is not null then m.expiry_date end asc nulls last, m.created_at desc, m.id) rn from m
  )
  select (select count(*) from m),
         coalesce((select jsonb_agg(public.hr_document_json(d) order by pg.rn) from pg join public.hr_employee_documents d on d.id = pg.id
                    where pg.rn > (v_page - 1) * v_size and pg.rn <= v_page * v_size), '[]'::jsonb)
    into v_total, v_rows;
  return jsonb_build_object('total', v_total, 'page', v_page, 'page_size', v_size, 'rows', v_rows);
exception
  when invalid_text_representation then raise exception 'HR:INVALID_VALUE';
end $$;

-- ====================================================================== dashboard
-- Real counts from the rows above, nothing estimated. p_branch / p_department narrow the employee figures (and the
-- employee documents); the organization counts are company-wide. New hires and leavers count hire_date /
-- termination_date inside [p_from, p_to] (default: 1 January of this year to today). Expiry windows are counted from
-- today for active employees (and company documents). Salary figures are basic_salary of active employees only, per
-- currency, until payroll components exist.
create or replace function public.hr_dashboard(p_from date default null, p_to date default null, p_branch uuid default null,
                                               p_department uuid default null) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  v_from date := coalesce(p_from, date_trunc('year', public.hr_today())::date);
  v_to date := coalesce(p_to, public.hr_today());
begin
  if v_to < v_from then raise exception 'HR:INVALID_DATES:to'; end if;
  return (
    with e as (
      select * from public.hr_employees x
       where (p_branch is null or x.branch_id = p_branch) and (p_department is null or x.department_id = p_department)
    ), a as (select * from e where status = 'active'),
    docs as (
      select d.* from public.hr_employee_documents d left join e on e.id = d.employee_id
       where d.deleted_at is null and d.expiry_date is not null
         and ((d.employee_id is null and p_branch is null and p_department is null) or e.status = 'active')
    )
    select jsonb_build_object(
      'as_of', public.hr_today(), 'from', v_from, 'to', v_to, 'branch_id', p_branch, 'department_id', p_department,
      'employees', jsonb_build_object(
        'total', (select count(*) from e),
        'active', (select count(*) from e where status = 'active'),
        'inactive', (select count(*) from e where status = 'inactive'),
        'terminated', (select count(*) from e where status = 'terminated')),
      'active_by_category', jsonb_build_object(
        'employee', (select count(*) from a where employment_category = 'employee'),
        'volunteer', (select count(*) from a where employment_category = 'volunteer')),
      'new_hires', (select count(*) from e where hire_date between v_from and v_to),
      'leavers', (select count(*) from (
                    select h.employee_id from public.hr_employee_history h join e on e.id = h.employee_id
                     where h.change_type = 'status' and h.after->>'status' = 'terminated' and h.effective_date between v_from and v_to
                    union
                    select h.employee_id from public.hr_employee_history h join e on e.id = h.employee_id
                     where h.change_type = 'status' and h.before->>'status' = 'terminated'
                       and nullif(h.before->>'termination_date', '')::date between v_from and v_to
                    union
                    select e.id from e where e.termination_date between v_from and v_to) x),
      'org', jsonb_build_object(
        'branches', (select count(*) from public.hr_branches where is_active),
        'departments', (select count(*) from public.hr_departments where is_active),
        'sections', (select count(*) from public.hr_sections where is_active),
        'job_titles', (select count(*) from public.hr_job_titles where is_active),
        'work_locations', (select count(*) from public.hr_work_locations where is_active),
        'teams', (select count(*) from public.hr_teams where is_active)),
      'per_department', (select coalesce(jsonb_agg(jsonb_build_object('id', g.department_id, 'name', d.name, 'name_ar', d.name_ar, 'count', g.n)
                           order by g.n desc, lower(coalesce(d.name, ''))), '[]'::jsonb)
                         from (select department_id, count(*) n from a group by department_id) g left join public.hr_departments d on d.id = g.department_id),
      'per_branch', (select coalesce(jsonb_agg(jsonb_build_object('id', g.branch_id, 'name', b.name, 'name_ar', b.name_ar, 'count', g.n)
                       order by g.n desc, lower(coalesce(b.name, ''))), '[]'::jsonb)
                     from (select branch_id, count(*) n from a group by branch_id) g left join public.hr_branches b on b.id = g.branch_id),
      'gender', (select coalesce(jsonb_agg(jsonb_build_object('gender', g.gender, 'count', g.n) order by g.n desc, g.gender nulls last), '[]'::jsonb)
                 from (select gender, count(*) n from a group by gender) g),
      'nationality', (select coalesce(jsonb_agg(jsonb_build_object('nationality', g.nationality, 'count', g.n) order by g.n desc, g.nationality nulls last), '[]'::jsonb)
                      from (select nationality, count(*) n from a group by nationality) g),
      'salary', jsonb_build_object(
        'basis', 'basic_salary_only',
        'employees_without_salary', (select count(*) from a where basic_salary is null),
        'by_currency', (select coalesce(jsonb_agg(jsonb_build_object('currency', s.currency, 'employees', s.n, 'total', s.total,
                          'average', s.average, 'max', s.max, 'min', s.min) order by s.currency), '[]'::jsonb)
                        from (select currency, count(*) n, sum(basic_salary) total, round(avg(basic_salary), 2) average,
                                     max(basic_salary) max, min(basic_salary) min
                                from a where basic_salary is not null group by currency) s)),
      'expiring', jsonb_build_object(
        'contracts', jsonb_build_object(
          'expired', (select count(*) from a where contract_end < public.hr_today()),
          'd30', (select count(*) from a where contract_end between public.hr_today() and public.hr_today() + 30),
          'd60', (select count(*) from a where contract_end between public.hr_today() and public.hr_today() + 60),
          'd90', (select count(*) from a where contract_end between public.hr_today() and public.hr_today() + 90)),
        'documents', jsonb_build_object(
          'expired', (select count(*) from docs where expiry_date < public.hr_today()),
          'd30', (select count(*) from docs where expiry_date between public.hr_today() and public.hr_today() + 30),
          'd60', (select count(*) from docs where expiry_date between public.hr_today() and public.hr_today() + 60),
          'd90', (select count(*) from docs where expiry_date between public.hr_today() and public.hr_today() + 90)),
        'id_documents', jsonb_build_object(
          'expired', (select count(*) from a where id_expiry < public.hr_today()),
          'd30', (select count(*) from a where id_expiry between public.hr_today() and public.hr_today() + 30),
          'd60', (select count(*) from a where id_expiry between public.hr_today() and public.hr_today() + 60),
          'd90', (select count(*) from a where id_expiry between public.hr_today() and public.hr_today() + 90)),
        'passports', jsonb_build_object(
          'expired', (select count(*) from a where passport_expiry < public.hr_today()),
          'd30', (select count(*) from a where passport_expiry between public.hr_today() and public.hr_today() + 30),
          'd60', (select count(*) from a where passport_expiry between public.hr_today() and public.hr_today() + 60),
          'd90', (select count(*) from a where passport_expiry between public.hr_today() and public.hr_today() + 90))))
  );
end $$;

-- ====================================================================== access: the server (service role) only
do $$
declare r text; t text; f text;
begin
  foreach t in array array['hr_branches', 'hr_departments', 'hr_sections', 'hr_job_titles', 'hr_work_locations', 'hr_teams',
                           'hr_team_members', 'hr_employees', 'hr_employee_documents', 'hr_employee_history', 'hr_audit'] loop
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
    execute format('revoke all on public.%I from public', t);
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant select, insert, update on public.%I to service_role', t);
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on sequence public.hr_employee_number_seq from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant usage, select on sequence public.hr_employee_number_seq to service_role;
    -- Team membership is replaced as a whole; nothing else is ever deleted, and history and audit are never rewritten.
    grant delete on public.hr_team_members to service_role;
    revoke delete on public.hr_employees, public.hr_employee_documents, public.hr_employee_history, public.hr_audit from service_role;
    revoke update on public.hr_employee_history, public.hr_audit from service_role;
    revoke truncate on public.hr_employees, public.hr_employee_documents, public.hr_employee_history, public.hr_audit from service_role;
  end if;

  foreach f in array array['hr_today()', 'hr_refuse_employee_delete()', 'hr_employee_view(public.hr_employees)', 'hr_employee_get(uuid)',
    'hr_save_employee(jsonb,uuid)', 'hr_set_employee_status(uuid,text,text,uuid,date)', 'hr_save_org_unit(text,jsonb,uuid)',
    'hr_set_team_members(uuid,jsonb,uuid)', 'hr_org_units(text)', 'hr_lookups()', 'hr_employee_list(jsonb)',
    'hr_document_json(public.hr_employee_documents)', 'hr_save_document(jsonb,uuid,boolean)', 'hr_document_attach(uuid,text,text,text,uuid,boolean,boolean)',
    'hr_document_content(uuid)', 'hr_document_delete(uuid,uuid)', 'hr_document_list(jsonb)', 'hr_dashboard(date,date,uuid,uuid)'] loop
    execute format('revoke all on function public.%s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.%s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') and f <> 'hr_refuse_employee_delete()' then
      execute format('grant execute on function public.%s to service_role', f);
    end if;
  end loop;
end $$;

commit;

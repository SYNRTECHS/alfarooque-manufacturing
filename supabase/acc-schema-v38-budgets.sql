-- v38: budgets. A budget is one named plan for one fiscal year: an amount per account per month. Budget against actual
-- is read from the ledger by the application (the existing trial-balance function), so no figure is stored twice.
-- Additive: three new tables only. Nothing existing is changed and nothing is posted. Server only (service role).
--
-- Status: draft (lines editable) -> approved (lines locked) -> closed. Only a draft's lines may change; a database
-- trigger enforces that, so no code path can edit an approved budget. Every change is written to acc_budget_audit.
-- Rollback: drop table if exists acc_budget_audit, acc_budget_lines, acc_budgets;

create table if not exists acc_budgets (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (btrim(name) <> ''),
  fiscal_year integer not null check (fiscal_year between 2000 and 2100),
  status      text not null default 'draft' check (status in ('draft', 'approved', 'closed')),
  notes       text,
  created_by  uuid,
  approved_by uuid,
  approved_at timestamptz,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create unique index if not exists acc_budgets_year_name_idx on acc_budgets (fiscal_year, lower(btrim(name)));

create table if not exists acc_budget_lines (
  id           bigint generated always as identity primary key,
  budget_id    uuid not null references acc_budgets (id) on delete cascade,
  account_code text not null check (btrim(account_code) <> ''),
  period       integer not null check (period between 1 and 12),
  amount       numeric(16, 4) not null,
  unique (budget_id, account_code, period)
);
create index if not exists acc_budget_lines_budget_idx on acc_budget_lines (budget_id);

create table if not exists acc_budget_audit (
  id        bigint generated always as identity primary key,
  budget_id uuid,
  action    text not null,
  actor     uuid,
  detail    jsonb not null default '{}'::jsonb,
  at        timestamptz not null default now()
);
create index if not exists acc_budget_audit_at_idx on acc_budget_audit (at);

create or replace function acc_budget_lines_guard() returns trigger language plpgsql as $$
declare v_id uuid := case when tg_op = 'DELETE' then old.budget_id else new.budget_id end; v_status text;
begin
  select status into v_status from acc_budgets where id = v_id;
  if v_status is not null and v_status <> 'draft' then raise exception 'ACC:BUDGET_LOCKED'; end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;

drop trigger if exists acc_budget_lines_guard_trg on acc_budget_lines;
create trigger acc_budget_lines_guard_trg before insert or update or delete on acc_budget_lines
  for each row execute function acc_budget_lines_guard();

/* The audit table is append-only. */
create or replace function acc_budget_audit_guard() returns trigger language plpgsql as $$
begin raise exception 'ACC:AUDIT_APPEND_ONLY'; end $$;
drop trigger if exists acc_budget_audit_guard_trg on acc_budget_audit;
create trigger acc_budget_audit_guard_trg before update or delete on acc_budget_audit
  for each row execute function acc_budget_audit_guard();

alter table acc_budgets enable row level security;
alter table acc_budget_lines enable row level security;
alter table acc_budget_audit enable row level security;

do $$
declare r text; t text;
begin
  foreach t in array array['acc_budgets', 'acc_budget_lines', 'acc_budget_audit'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.acc_budgets, public.acc_budget_lines to service_role;
    grant select, insert on public.acc_budget_audit to service_role;
    grant usage, select on all sequences in schema public to service_role;
  end if;
end $$;

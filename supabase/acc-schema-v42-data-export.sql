-- v42: data export log. The Data export page (Settings) lets an administrator download the accounting data as CSV or
-- Excel for their own archive. Every download is written here: who, which dataset, which filters, how many rows.
-- The export itself reads existing tables and changes nothing. Append-only, server only.
-- Additive: one table. Rollback: drop table if exists acc_export_audit;

create table if not exists acc_export_audit (
  id        bigint generated always as identity primary key,
  dataset   text not null,
  format    text not null check (format in ('csv', 'xlsx')),
  row_count integer not null check (row_count >= 0),
  params    jsonb not null default '{}'::jsonb,
  actor     uuid,
  at        timestamptz not null default now()
);
create index if not exists acc_export_audit_at_idx on acc_export_audit (at);

create or replace function acc_export_audit_guard() returns trigger language plpgsql as $$
begin raise exception 'ACC:AUDIT_APPEND_ONLY'; end $$;
drop trigger if exists acc_export_audit_guard_trg on acc_export_audit;
create trigger acc_export_audit_guard_trg before update or delete on acc_export_audit
  for each row execute function acc_export_audit_guard();

alter table acc_export_audit enable row level security;

do $$
declare r text;
begin
  revoke all on public.acc_export_audit from public;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.acc_export_audit from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert on public.acc_export_audit to service_role;
    grant usage, select on all sequences in schema public to service_role;
  end if;
end $$;

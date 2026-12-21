-- v41: payment methods. A payment method is how money is received or paid (cash, bank transfer, card, cheque) and
-- the cash or bank account of the ledger it goes through, with the fee percentage a card or bank charges and the text
-- shown on statements. It is master data: it carries no money and posts nothing by itself. A method may be linked to
-- a cash box or bank account of this application (acc_money_accounts, v25); until it is, it is a described method with
-- no account to post to, and the screen says so.
-- The nine methods SmartLife holds (read-only, read on 2026-12-22) are copied in once as starting data:
-- name, type, the ledger account number they point to, fee and statement text, with stray spaces tidied. Nothing is written
-- to SmartLife.
-- Additive: two tables and seed rows (idempotent). Nothing existing is changed.
-- Rollback: drop table if exists acc_payment_method_audit, acc_payment_methods;

create table if not exists acc_payment_methods (
  id                uuid primary key default gen_random_uuid(),
  name              text not null check (btrim(name) <> ''),
  name_ar           text,
  method_type       text not null check (method_type in ('cash', 'bank_transfer', 'card', 'cheque', 'other')),
  money_account_id  uuid references acc_money_accounts (id),
  ledger_account_code text,
  commission_pct    numeric(7, 4) not null default 0 check (commission_pct >= 0 and commission_pct <= 100),
  statement_text    text,
  notes             text,
  is_default        boolean not null default false,
  is_active         boolean not null default true,
  sort_order        integer not null default 0,
  source_system     text,
  source_ref        text,
  created_by        uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create unique index if not exists acc_payment_methods_name_idx on acc_payment_methods (lower(btrim(name)));
create unique index if not exists acc_payment_methods_default_idx on acc_payment_methods (is_default) where is_default;
create unique index if not exists acc_payment_methods_source_idx on acc_payment_methods (source_system, source_ref) where source_system is not null;

create table if not exists acc_payment_method_audit (
  id        bigint generated always as identity primary key,
  method_id uuid,
  action    text not null,
  actor     uuid,
  detail    jsonb not null default '{}'::jsonb,
  at        timestamptz not null default now()
);
create or replace function acc_payment_method_audit_guard() returns trigger language plpgsql as $$
begin raise exception 'ACC:AUDIT_APPEND_ONLY'; end $$;
drop trigger if exists acc_payment_method_audit_guard_trg on acc_payment_method_audit;
create trigger acc_payment_method_audit_guard_trg before update or delete on acc_payment_method_audit
  for each row execute function acc_payment_method_audit_guard();

-- Starting data: SmartLife's nine payment methods, as read. Type: cash -> cash, wire_transfers -> bank_transfer,
-- span / visa / master -> card. No English names were invented: the name is the source name.
insert into acc_payment_methods (name, name_ar, method_type, ledger_account_code, commission_pct, statement_text, source_system, source_ref, sort_order) values
  ('تحويل بنكي', 'تحويل بنكي', 'bank_transfer', '1030101', 0, 'تحويل', 'smartlife', '5', 1),
  ('نقدا cash صندوق رقم 1', 'نقدا cash صندوق رقم 1', 'cash', '10303001', 0, 'نقدا', 'smartlife', '2', 2),
  ('بطاقة بنك الانماء 79', 'بطاقة بنك الانماء 79', 'card', '1030102', 0, 'بطاقة بنك الانماء 79', 'smartlife', '6', 3),
  ('بطاقة بنك الانماء 41', 'بطاقة بنك الانماء 41', 'card', '1030103', 0, 'شبكة', 'smartlife', '1', 4),
  ('فيزا كارد', 'فيزا كارد', 'card', '1030101', 0, 'دفعة فيزا كارد', 'smartlife', '3', 5),
  ('ماستر كارد', 'ماستر كارد', 'card', '1030101', 0, 'دفعة ماستر كارد', 'smartlife', '4', 6),
  ('نقدا cash صندوق المشتريات', 'نقدا cash صندوق المشتريات', 'cash', '10303002', 0, 'نقدا', 'smartlife', '7', 7),
  ('تحويل بنكي الاهلي', 'تحويل بنكي الاهلي', 'bank_transfer', '1030104', 0, 'تحويل بنكي الاهلي السعودي', 'smartlife', '8', 8),
  ('نقدا cash صندوق الادارة', 'نقدا cash صندوق الادارة', 'cash', '10303003', 0, 'نقدا', 'smartlife', '9', 9)
on conflict (source_system, source_ref) where source_system is not null do nothing;

alter table acc_payment_methods enable row level security;
alter table acc_payment_method_audit enable row level security;

do $$
declare r text; t text;
begin
  foreach t in array array['acc_payment_methods', 'acc_payment_method_audit'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.acc_payment_methods to service_role;
    grant select, insert on public.acc_payment_method_audit to service_role;
    grant usage, select on all sequences in schema public to service_role;
  end if;
end $$;

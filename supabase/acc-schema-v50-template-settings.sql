-- v50: print template settings. A single row of optional text and switches for printed documents. Every value starts empty
-- or at the current behaviour, so nothing printed changes until an administrator sets something:
--   voucher_footer_en / _ar        a line printed at the foot of receipt, payment and expense vouchers
--   voucher_show_payment_method    whether the voucher print shows the payment method line (on, as v47 prints it)
--   invoice_terms_en / _ar         terms stored for the invoice print; the approved invoice layout does NOT read them yet:
--   invoice_footer_en / _ar        wiring them into the fiscal invoice print is a separate approved change (ZATCA print is Codex's)
-- Additive: one table, one audit table (append-only). Server only. Nothing posted or changed.
-- Rollback: drop table if exists acc_template_settings_audit, acc_template_settings;

create table if not exists acc_template_settings (
  id                          boolean primary key default true check (id),   -- one row only
  voucher_footer_en           text check (voucher_footer_en is null or length(voucher_footer_en) <= 300),
  voucher_footer_ar           text check (voucher_footer_ar is null or length(voucher_footer_ar) <= 300),
  voucher_show_payment_method boolean not null default true,
  invoice_terms_en            text check (invoice_terms_en is null or length(invoice_terms_en) <= 2000),
  invoice_terms_ar            text check (invoice_terms_ar is null or length(invoice_terms_ar) <= 2000),
  invoice_footer_en           text check (invoice_footer_en is null or length(invoice_footer_en) <= 300),
  invoice_footer_ar           text check (invoice_footer_ar is null or length(invoice_footer_ar) <= 300),
  updated_by                  uuid,
  updated_at                  timestamptz not null default now()
);
insert into acc_template_settings (id) values (true) on conflict (id) do nothing;

create table if not exists acc_template_settings_audit (
  id     bigint generated always as identity primary key,
  actor  uuid,
  before jsonb,
  after  jsonb,
  at     timestamptz not null default now()
);
create or replace function acc_template_settings_audit_guard() returns trigger language plpgsql as $$
begin raise exception 'ACC:AUDIT_APPEND_ONLY'; end $$;
drop trigger if exists acc_template_settings_audit_guard_trg on acc_template_settings_audit;
create trigger acc_template_settings_audit_guard_trg before update or delete on acc_template_settings_audit
  for each row execute function acc_template_settings_audit_guard();

alter table acc_template_settings enable row level security;
alter table acc_template_settings_audit enable row level security;

do $$
declare r text; t text;
begin
  foreach t in array array['acc_template_settings', 'acc_template_settings_audit'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, update on public.acc_template_settings to service_role;
    grant select, insert on public.acc_template_settings_audit to service_role;
    grant usage, select on all sequences in schema public to service_role;
  end if;
end $$;

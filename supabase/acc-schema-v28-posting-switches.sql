-- =============================================================================
-- AL FAROOQUE ERP — Native posting switches, turned on from Accounting setup when their prerequisites are met
-- Version: acc-schema-v28-posting-switches
-- Run AFTER acc-schema-v25-vouchers-journals.sql (native_voucher_posting_enabled) and acc-schema-v18 (setup).
--
-- STATUS: WRITTEN, NOT APPLIED (2026-12-17).
--
-- Until now the three native posting switches in acc_settings could only be changed in SQL:
--   native_invoice_issuing_enabled  sales invoices and their notes
--   native_bill_posting_enabled     purchase invoices and their notes
--   native_voucher_posting_enabled  receipt, payment and expense vouchers, cash and bank transfers, journal entries
-- An administrator can now switch each on and off from Settings > Accounting setup. Switching ON is refused until
-- the books can take native postings:
--   * every required posting account (sales, output VAT, receivables, purchases, input VAT, payables, cash, bank) is
--     mapped to an active, postable account of a fitting type;
--   * a cutover date is set (native documents start on it; SmartLife stays the record before it);
--   * an opening balance is posted on that cutover date (so native balances start from the old books);
--   * a fiscal period covers today (Riyadh) and is open;
--   * sales invoices only: ZATCA production issuance is configured (acc_zatca_config.production_enabled on a
--     production database). Native sales invoices must be reported or cleared by our own ZATCA device.
-- Switching OFF is always allowed. Both need a reason and are audited (acc_posting_switch_audit). Nothing else
-- changes: the database functions keep checking the switches, posting accounts, periods and cutover themselves.
-- Additive: one new table (RLS on, no policies), three new functions.
-- =============================================================================
begin;

create table if not exists acc_posting_switch_audit (
  id            bigint generated always as identity primary key,
  switch_name   text not null,
  enabled       boolean not null,
  reason        text not null check (length(reason) between 5 and 500),
  actor         uuid not null,
  readiness     jsonb not null default '{}'::jsonb,
  at            timestamptz not null default now()
);
create index if not exists acc_posting_switch_audit_at_idx on acc_posting_switch_audit (switch_name, at desc);
alter table acc_posting_switch_audit enable row level security;

-- What a switch still needs: { switch, ready, checks: [{ key, ok, detail }] }.
create or replace function acc_posting_switch_readiness(p_switch text) returns jsonb language plpgsql stable as $$
declare
  v_today date := (now() at time zone 'Asia/Riyadh')::date;
  v_cutover date;
  v_missing text[];
  v_checks jsonb := '[]'::jsonb;
  v_opening boolean;
  v_period record;
  v_zatca boolean;
begin
  if p_switch not in ('native_invoice_issuing_enabled', 'native_bill_posting_enabled', 'native_voucher_posting_enabled') then
    raise exception 'ACC:UNKNOWN_SWITCH';
  end if;
  select cutover_date into v_cutover from acc_settings order by updated_at limit 1;

  select coalesce(array_agg(k order by k), '{}') into v_missing
    from unnest(array['sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'cash', 'bank']) k
   where not exists (select 1 from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id
                      where p.key = k and c.is_active and c.is_postable and acc_posting_type_ok(p.key, c.account_type));
  v_checks := v_checks || jsonb_build_object('key', 'posting_accounts', 'ok', cardinality(v_missing) = 0, 'detail', to_jsonb(v_missing));
  v_checks := v_checks || jsonb_build_object('key', 'cutover_date', 'ok', v_cutover is not null, 'detail', v_cutover);

  select exists (select 1 from acc_opening_balances o join acc_journal_entries e on e.id = o.entry_id
                  where o.reversed_at is null and o.cutover_date = v_cutover and o.line_count > 0
                    and e.status = 'Posted' and e.entry_date = v_cutover) into v_opening;
  v_checks := v_checks || jsonb_build_object('key', 'opening_balance', 'ok', coalesce(v_opening, false), 'detail', null);

  select name, is_closed into v_period from acc_periods where v_today between start_date and end_date order by start_date limit 1;
  v_checks := v_checks || jsonb_build_object('key', 'open_period', 'ok', v_period.name is not null and v_period.is_closed is false,
                                             'detail', jsonb_build_object('today', v_today, 'period', v_period.name, 'closed', v_period.is_closed));

  if p_switch = 'native_invoice_issuing_enabled' then
    select exists (select 1 from acc_zatca_config where production_enabled and not database_is_test) into v_zatca;
    v_checks := v_checks || jsonb_build_object('key', 'zatca_production', 'ok', coalesce(v_zatca, false), 'detail', null);
  end if;

  return jsonb_build_object('switch', p_switch,
    'ready', not exists (select 1 from jsonb_array_elements(v_checks) c where (c->>'ok')::boolean is not true),
    'checks', v_checks);
end $$;

-- All three switches with their state and readiness, for the setup screen.
create or replace function acc_posting_switches() returns jsonb language sql stable as $$
  select jsonb_agg(acc_posting_switch_readiness(s) || jsonb_build_object('enabled', case s
           when 'native_invoice_issuing_enabled' then coalesce((select native_invoice_issuing_enabled from acc_settings order by updated_at limit 1), false)
           when 'native_bill_posting_enabled' then coalesce((select native_bill_posting_enabled from acc_settings order by updated_at limit 1), false)
           else coalesce((select native_voucher_posting_enabled from acc_settings order by updated_at limit 1), false) end,
         'last_change', (select jsonb_build_object('enabled', a.enabled, 'reason', a.reason, 'actor', a.actor, 'at', a.at)
                           from acc_posting_switch_audit a where a.switch_name = s order by a.at desc limit 1))
         order by s)
  from unnest(array['native_invoice_issuing_enabled', 'native_bill_posting_enabled', 'native_voucher_posting_enabled']) s;
$$;

-- Turn a switch on (only when ready) or off. A reason of 5 to 500 characters and the acting user are required.
-- ON: the settings row is locked and the prerequisite tables are taken in SHARE mode first, so a concurrent change to
-- posting accounts, the chart, the opening balance, journals, periods or the ZATCA configuration either commits before
-- the check (and is seen by it) or waits until this transaction ends. The posting functions keep enforcing accounts,
-- periods and cutover at posting time as well. OFF needs no readiness, so it works even if a prerequisite cannot be read.
create or replace function acc_set_posting_switch(p_switch text, p_enabled boolean, p_reason text, p_actor uuid default null)
returns jsonb language plpgsql as $$
declare v_ready jsonb := '{}'::jsonb; v_first text; v_id uuid;
begin
  if p_switch is null or p_switch not in ('native_invoice_issuing_enabled', 'native_bill_posting_enabled', 'native_voucher_posting_enabled') then
    raise exception 'ACC:UNKNOWN_SWITCH';
  end if;
  if p_enabled is null then raise exception 'ACC:INVALID_PATCH'; end if;
  if length(coalesce(trim(p_reason), '')) not between 5 and 500 then raise exception 'ACC:REASON_REQUIRED'; end if;
  if p_actor is null then raise exception 'ACC:ACTOR_REQUIRED'; end if;
  select id into v_id from acc_settings order by updated_at limit 1 for update;
  if v_id is null then raise exception 'ACC:SETTINGS_MISSING'; end if;
  if p_enabled then
    lock table acc_posting_accounts, acc_chart_of_accounts, acc_opening_balances, acc_journal_entries, acc_periods, acc_zatca_config in share mode;
    v_ready := acc_posting_switch_readiness(p_switch);
  end if;
  if p_enabled and (v_ready->>'ready')::boolean is not true then
    select c->>'key' into v_first from jsonb_array_elements(v_ready->'checks') c where (c->>'ok')::boolean is not true limit 1;
    raise exception using message = 'ACC:SWITCH_NOT_READY:' || v_first, detail = (v_ready->'checks')::text;
  end if;
  update acc_settings set
    native_invoice_issuing_enabled = case when p_switch = 'native_invoice_issuing_enabled' then p_enabled else native_invoice_issuing_enabled end,
    native_bill_posting_enabled    = case when p_switch = 'native_bill_posting_enabled' then p_enabled else native_bill_posting_enabled end,
    native_voucher_posting_enabled = case when p_switch = 'native_voucher_posting_enabled' then p_enabled else native_voucher_posting_enabled end,
    updated_at = now()
  where id = v_id;
  insert into acc_posting_switch_audit (switch_name, enabled, reason, actor, readiness)
  values (p_switch, p_enabled, trim(p_reason), p_actor, v_ready);
  return jsonb_build_object('switch', p_switch, 'enabled', p_enabled);
end $$;

-- Only the service role (the server) runs these and writes the audit; nobody updates or deletes audit rows.
do $grants$
declare r text; f text;
begin
  foreach f in array array['acc_posting_switch_readiness(text)', 'acc_posting_switches()', 'acc_set_posting_switch(text,boolean,text,uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
  foreach r in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on table acc_posting_switch_audit from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant select, insert on table acc_posting_switch_audit to service_role';
  end if;
end
$grants$;

commit;

-- v49: approval of purchase invoices (bills). v43 gave vouchers approval rules; this adds the same for bills: a rule of
-- kind 'bill' ("a purchase invoice from this amount must be approved before it is posted, by someone other than the person who
-- prepared it"), an approval kept for the version approved (any later edit makes it stale), and the same read-only gate the
-- application asks before posting. Sales invoices are not part of this: their posting is tied to ZATCA and stays with Codex.
-- Additive: widens the kinds a rule may have (v43's check), one table, two functions. Nothing is posted or changed.
-- Rollback: drop function if exists acc_bill_approval_gate(uuid), acc_approve_bill(uuid, integer, text, uuid);
--           drop table if exists acc_bill_approvals;  (delete rules of kind 'bill' first to restore v43's check)

alter table acc_approval_rules drop constraint if exists acc_approval_rules_kind_check;
alter table acc_approval_rules add constraint acc_approval_rules_kind_check check (kind in ('receipt', 'payment', 'expense', 'transfer', 'journal', 'bill'));

create table if not exists acc_bill_approvals (
  bill_id          uuid primary key references acc_bills (id) on delete cascade,
  approved_version integer not null,
  approved_by      uuid,
  approved_at      timestamptz not null default now(),
  note             text check (note is null or length(note) <= 500)
);
alter table acc_bill_approvals enable row level security;

create or replace function acc_bill_approval_gate(p_bill uuid) returns jsonb language plpgsql stable as $$
declare b acc_bills%rowtype; r acc_approval_rules%rowtype; a acc_bill_approvals%rowtype; v_required boolean; v_valid boolean; v_same boolean;
begin
  select * into b from acc_bills where id = p_bill;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  select * into r from acc_approval_rules where kind = 'bill' and is_active and b.total_amount >= min_amount;
  v_required := found;
  select * into a from acc_bill_approvals where bill_id = p_bill;
  v_valid := found and a.approved_version = b.version;
  v_same := v_required and r.require_other_person and v_valid and a.approved_by is not null and b.created_by is not null and a.approved_by = b.created_by;
  return jsonb_build_object('bill_id', b.id, 'amount', b.total_amount, 'version', b.version, 'created_by', b.created_by,
    'rule_id', case when v_required then r.id end, 'required', v_required, 'min_amount', case when v_required then r.min_amount end,
    'require_other_person', case when v_required then r.require_other_person end,
    'approved', a.bill_id is not null, 'valid', v_valid, 'approved_by', a.approved_by, 'approved_at', a.approved_at,
    'same_person', v_same, 'ok', (not v_required) or (v_valid and not v_same));
end $$;

create or replace function acc_approve_bill(p_bill uuid, p_expected_version integer, p_note text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare b acc_bills%rowtype; r acc_approval_rules%rowtype; v_rule boolean;
begin
  select * into b from acc_bills where id = p_bill for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if b.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if p_expected_version is null or p_expected_version <> b.version then raise exception 'ACC:STALE_VERSION'; end if;
  if length(coalesce(p_note, '')) > 500 then raise exception 'ACC:REASON_TOO_LONG'; end if;
  select * into r from acc_approval_rules where kind = 'bill' and is_active and b.total_amount >= min_amount;
  v_rule := found;
  if v_rule and r.require_other_person and p_actor is not null and b.created_by is not null and p_actor = b.created_by then raise exception 'ACC:SAME_PERSON'; end if;
  insert into acc_bill_approvals (bill_id, approved_version, approved_by, approved_at, note)
  values (p_bill, b.version, p_actor, now(), nullif(btrim(p_note), ''))
  on conflict (bill_id) do update set approved_version = excluded.approved_version, approved_by = excluded.approved_by, approved_at = excluded.approved_at, note = excluded.note;
  insert into acc_approval_audit (voucher_id, rule_id, action, actor, detail)
  values (null, case when v_rule then r.id end, 'approve_bill', p_actor, jsonb_build_object('bill_id', p_bill, 'number', b.bill_number, 'version', b.version, 'amount', b.total_amount, 'note', nullif(btrim(p_note), '')));
  return jsonb_build_object('bill_id', p_bill, 'approved_version', b.version, 'approved', true);
end $$;

do $$
declare r text; f text;
begin
  execute 'revoke all on public.acc_bill_approvals from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.acc_bill_approvals from %I', r); end if;
  end loop;
  foreach f in array array['acc_bill_approval_gate(uuid)', 'acc_approve_bill(uuid, integer, text, uuid)'] loop
    execute format('revoke all on function public.%s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.%s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function public.%s to service_role', f); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant select, insert, update, delete on public.acc_bill_approvals to service_role; end if;
end $$;

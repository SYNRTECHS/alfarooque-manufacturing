-- v43: approval workflows. An approval rule says: a voucher of this kind at or above this amount must be approved
-- before it can be posted, and (optionally) by someone other than the person who prepared it. The approval itself is
-- the one v32 already keeps (acc_journal_approvals: valid only for the version approved, so any later edit makes it
-- stale); v32 offered it for journals only, v43 offers it for every voucher kind and adds the separation-of-duties check.
-- The rules are enforced where vouchers are posted by the application (lib/vouchersStore.js asks acc_voucher_approval_gate
-- first); acc_post_voucher itself is not changed. With no active rule nothing changes for anyone.
-- Additive: two tables and three functions. Nothing existing is changed and nothing is posted.
-- Rollback: drop function if exists acc_voucher_approval_gate(uuid), acc_approve_voucher(uuid, integer, text, uuid);
--           drop table if exists acc_approval_audit, acc_approval_rules;

create table if not exists acc_approval_rules (
  id                   uuid primary key default gen_random_uuid(),
  kind                 text not null unique check (kind in ('receipt', 'payment', 'expense', 'transfer', 'journal')),
  min_amount           numeric(16, 4) not null default 0 check (min_amount >= 0),
  require_other_person boolean not null default true,
  is_active            boolean not null default true,
  updated_by           uuid,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

create table if not exists acc_approval_audit (
  id         bigint generated always as identity primary key,
  voucher_id uuid,
  rule_id    uuid,
  action     text not null,
  actor      uuid,
  detail     jsonb not null default '{}'::jsonb,
  at         timestamptz not null default now()
);
create or replace function acc_approval_audit_guard() returns trigger language plpgsql as $$
begin raise exception 'ACC:AUDIT_APPEND_ONLY'; end $$;
drop trigger if exists acc_approval_audit_guard_trg on acc_approval_audit;
create trigger acc_approval_audit_guard_trg before update or delete on acc_approval_audit
  for each row execute function acc_approval_audit_guard();

/* Does this voucher need approval, and does it have a valid one? Read-only. */
create or replace function acc_voucher_approval_gate(p_voucher uuid) returns jsonb language plpgsql stable as $$
declare v acc_vouchers%rowtype; r acc_approval_rules%rowtype; a acc_journal_approvals%rowtype;
        v_required boolean; v_valid boolean; v_same boolean;
begin
  select * into v from acc_vouchers where id = p_voucher;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  select * into r from acc_approval_rules where kind = v.kind and is_active and v.amount >= min_amount;
  v_required := found;
  select * into a from acc_journal_approvals where voucher_id = p_voucher;
  v_valid := found and a.approved_version = v.version;
  v_same := v_required and r.require_other_person and v_valid and a.approved_by is not null and v.created_by is not null and a.approved_by = v.created_by;
  return jsonb_build_object('voucher_id', v.id, 'kind', v.kind, 'amount', v.amount, 'version', v.version, 'created_by', v.created_by,
    'rule_id', case when v_required then r.id end, 'required', v_required, 'min_amount', case when v_required then r.min_amount end,
    'require_other_person', case when v_required then r.require_other_person end,
    'approved', a.voucher_id is not null, 'valid', v_valid, 'approved_by', a.approved_by, 'approved_at', a.approved_at,
    'same_person', v_same, 'ok', (not v_required) or (v_valid and not v_same));
end $$;

/* Approve a draft voucher at its current version, of any kind. The person who prepared it cannot approve it when an
   active rule that applies requires another person. A later edit moves the version on and makes the approval stale. */
create or replace function acc_approve_voucher(p_voucher uuid, p_expected_version integer, p_note text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_vouchers%rowtype; r acc_approval_rules%rowtype; v_rule boolean;
begin
  select * into v from acc_vouchers where id = p_voucher for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if p_expected_version is null or p_expected_version <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
  if length(coalesce(p_note, '')) > 500 then raise exception 'ACC:REASON_TOO_LONG'; end if;
  select * into r from acc_approval_rules where kind = v.kind and is_active and v.amount >= min_amount;
  v_rule := found;
  if v_rule and r.require_other_person and p_actor is not null and v.created_by is not null and p_actor = v.created_by then raise exception 'ACC:SAME_PERSON'; end if;
  insert into acc_journal_approvals (voucher_id, approved_version, approved_by, approved_at, note)
  values (p_voucher, v.version, p_actor, now(), nullif(btrim(p_note), ''))
  on conflict (voucher_id) do update set approved_version = excluded.approved_version, approved_by = excluded.approved_by,
                                         approved_at = excluded.approved_at, note = excluded.note;
  insert into acc_approval_audit (voucher_id, rule_id, action, actor, detail)
  values (p_voucher, case when v_rule then r.id end, 'approve', p_actor, jsonb_build_object('kind', v.kind, 'version', v.version, 'amount', v.amount, 'note', nullif(btrim(p_note), '')));
  return jsonb_build_object('voucher_id', p_voucher, 'approved_version', v.version, 'approved', true);
end $$;

alter table acc_approval_rules enable row level security;
alter table acc_approval_audit enable row level security;

do $$
declare r text; t text; f text;
begin
  foreach t in array array['acc_approval_rules', 'acc_approval_audit'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
  end loop;
  foreach f in array array['acc_voucher_approval_gate(uuid)', 'acc_approve_voucher(uuid, integer, text, uuid)'] loop
    execute format('revoke all on function public.%s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.%s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function public.%s to service_role', f); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.acc_approval_rules to service_role;
    grant select, insert on public.acc_approval_audit to service_role;
    grant usage, select on all sequences in schema public to service_role;
  end if;
end $$;

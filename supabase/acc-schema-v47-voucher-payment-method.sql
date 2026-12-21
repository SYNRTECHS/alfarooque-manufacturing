-- v47: the payment method chosen on a voucher. A receipt, payment or expense voucher can name the payment method it was
-- made with (Settings -> Payment methods, v41). The choice is kept beside the voucher, with the method's name and type
-- copied at the moment it was chosen, so a later rename of the method never changes what an old voucher says.
-- Rules held by the database: only a draft voucher can have its method set or cleared (a posted or reversed voucher keeps
-- what it had); the method must be active and go through the same cash or bank account the voucher names; one method per
-- voucher. acc_save_voucher and acc_post_voucher (v25) are not touched: the application sets the method right after a save.
-- Additive: one table, one function. Nothing existing is changed and nothing is posted.
-- Rollback: drop function if exists acc_set_voucher_payment_method(uuid, uuid, uuid); drop table if exists acc_voucher_payment_methods;

create table if not exists acc_voucher_payment_methods (
  voucher_id        uuid primary key references acc_vouchers (id) on delete cascade,
  payment_method_id uuid not null references acc_payment_methods (id),
  method_name       text not null,
  method_name_ar    text,
  method_type       text not null,
  set_by            uuid,
  set_at            timestamptz not null default now()
);
create index if not exists acc_voucher_payment_methods_method_idx on acc_voucher_payment_methods (payment_method_id);

create or replace function acc_voucher_payment_methods_guard() returns trigger language plpgsql as $$
declare v_id uuid := case when tg_op = 'DELETE' then old.voucher_id else new.voucher_id end; v_status text;
begin
  select status into v_status from acc_vouchers where id = v_id;
  -- the voucher row is gone (a draft was deleted and this row follows it): allowed
  if v_status is not null and v_status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists acc_voucher_payment_methods_guard_trg on acc_voucher_payment_methods;
create trigger acc_voucher_payment_methods_guard_trg before insert or update or delete on acc_voucher_payment_methods
  for each row execute function acc_voucher_payment_methods_guard();

/* Sets (p_method not null) or clears (null) the payment method of a draft voucher. */
create or replace function acc_set_voucher_payment_method(p_voucher uuid, p_method uuid, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_vouchers%rowtype; m acc_payment_methods%rowtype;
begin
  select * into v from acc_vouchers where id = p_voucher for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if p_method is null then
    delete from acc_voucher_payment_methods where voucher_id = p_voucher;
    return jsonb_build_object('voucher_id', p_voucher, 'payment_method', null);
  end if;
  if v.kind not in ('receipt', 'payment', 'expense') then raise exception 'ACC:METHOD_NOT_FOR_KIND'; end if;
  select * into m from acc_payment_methods where id = p_method;
  if not found then raise exception 'ACC:METHOD_NOT_FOUND'; end if;
  if not m.is_active then raise exception 'ACC:METHOD_INACTIVE'; end if;
  if m.money_account_id is null or v.money_account_id is distinct from m.money_account_id then raise exception 'ACC:METHOD_ACCOUNT_MISMATCH'; end if;
  insert into acc_voucher_payment_methods (voucher_id, payment_method_id, method_name, method_name_ar, method_type, set_by)
  values (p_voucher, m.id, m.name, m.name_ar, m.method_type, p_actor)
  on conflict (voucher_id) do update set payment_method_id = excluded.payment_method_id, method_name = excluded.method_name,
    method_name_ar = excluded.method_name_ar, method_type = excluded.method_type, set_by = excluded.set_by, set_at = now();
  return jsonb_build_object('voucher_id', p_voucher, 'payment_method', jsonb_build_object('id', m.id, 'name', m.name, 'name_ar', m.name_ar, 'type', m.method_type));
end $$;

alter table acc_voucher_payment_methods enable row level security;

do $$
declare r text;
begin
  execute 'revoke all on public.acc_voucher_payment_methods from public';
  execute 'revoke all on function public.acc_set_voucher_payment_method(uuid, uuid, uuid) from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.acc_voucher_payment_methods from %I', r);
      execute format('revoke all on function public.acc_set_voucher_payment_method(uuid, uuid, uuid) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.acc_voucher_payment_methods to service_role;
    grant execute on function public.acc_set_voucher_payment_method(uuid, uuid, uuid) to service_role;
  end if;
end $$;

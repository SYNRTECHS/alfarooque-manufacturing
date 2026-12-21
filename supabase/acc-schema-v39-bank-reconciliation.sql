-- v39: bank reconciliation. The books are matched to a bank (or cash) statement: the accountant ticks the ledger lines
-- the statement shows, enters the statement's ending balance, and completes the reconciliation when the statement
-- balance equals the opening balance plus the ticked lines. The ledger itself is never changed: a tick is a note kept
-- here about a ledger line (imported or native), and a completed reconciliation is immutable.
-- Additive: three tables and one read-only function. Nothing existing is changed and nothing is posted. Server only.
--
-- Rules held by the database: a ledger line is cleared in at most one reconciliation; ticks can change only while the
-- reconciliation is open; a completed reconciliation cannot be edited or deleted; the audit table is append-only.
-- Rollback: drop function if exists acc_recon_candidate_lines(text, date, uuid);
--           drop table if exists acc_bank_recon_audit, acc_bank_reconciliation_lines, acc_bank_reconciliations;

create table if not exists acc_bank_reconciliations (
  id                uuid primary key default gen_random_uuid(),
  account_code      text not null check (btrim(account_code) <> ''),
  statement_date    date not null,
  statement_balance numeric(16, 4) not null,
  opening_balance   numeric(16, 4) not null default 0,
  status            text not null default 'open' check (status in ('open', 'completed')),
  notes             text,
  created_by        uuid,
  completed_by      uuid,
  completed_at      timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index if not exists acc_bank_reconciliations_account_idx on acc_bank_reconciliations (account_code, statement_date);
-- one open reconciliation per account at a time
create unique index if not exists acc_bank_reconciliations_one_open_idx on acc_bank_reconciliations (account_code) where status = 'open';

create table if not exists acc_bank_reconciliation_lines (
  id                uuid primary key default gen_random_uuid(),
  reconciliation_id uuid not null references acc_bank_reconciliations (id) on delete cascade,
  src               text not null check (src in ('imported', 'native')),
  entry_key         text not null,
  line_key          text not null,
  amount            numeric(16, 4) not null,
  created_at        timestamptz not null default now()
);
create unique index if not exists acc_bank_reconciliation_lines_line_idx on acc_bank_reconciliation_lines (src, entry_key, line_key);
create index if not exists acc_bank_reconciliation_lines_recon_idx on acc_bank_reconciliation_lines (reconciliation_id);

create table if not exists acc_bank_recon_audit (
  id                bigint generated always as identity primary key,
  reconciliation_id uuid,
  action            text not null,
  actor             uuid,
  detail            jsonb not null default '{}'::jsonb,
  at                timestamptz not null default now()
);

create or replace function acc_bank_recon_lines_guard() returns trigger language plpgsql as $$
declare v_id uuid := case when tg_op = 'DELETE' then old.reconciliation_id else new.reconciliation_id end; v_status text;
begin
  select status into v_status from acc_bank_reconciliations where id = v_id;
  if v_status is not null and v_status <> 'open' then raise exception 'ACC:RECONCILIATION_LOCKED'; end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists acc_bank_recon_lines_guard_trg on acc_bank_reconciliation_lines;
create trigger acc_bank_recon_lines_guard_trg before insert or update or delete on acc_bank_reconciliation_lines
  for each row execute function acc_bank_recon_lines_guard();

/* A completed reconciliation never changes or goes away; reopening is a status change from the application and is
   refused here for anything but the status, completion fields and update time. */
create or replace function acc_bank_recon_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then
    if old.status <> 'open' then raise exception 'ACC:RECONCILIATION_LOCKED'; end if;
    return old;
  end if;
  if old.status = 'completed' and new.status = 'completed' then raise exception 'ACC:RECONCILIATION_LOCKED'; end if;
  if old.status = 'completed' and (new.account_code, new.statement_date, new.statement_balance, new.opening_balance)
     is distinct from (old.account_code, old.statement_date, old.statement_balance, old.opening_balance) then
    raise exception 'ACC:RECONCILIATION_LOCKED';
  end if;
  return new;
end $$;
drop trigger if exists acc_bank_recon_guard_trg on acc_bank_reconciliations;
create trigger acc_bank_recon_guard_trg before update or delete on acc_bank_reconciliations
  for each row execute function acc_bank_recon_guard();

create or replace function acc_bank_recon_audit_guard() returns trigger language plpgsql as $$
begin raise exception 'ACC:AUDIT_APPEND_ONLY'; end $$;
drop trigger if exists acc_bank_recon_audit_guard_trg on acc_bank_recon_audit;
create trigger acc_bank_recon_audit_guard_trg before update or delete on acc_bank_recon_audit
  for each row execute function acc_bank_recon_audit_guard();

/* The ledger lines of one account up to a date that this reconciliation may tick: counted lines of the one ledger
   (imported history after the cutover rule, and native), each with the reconciliation that already cleared it, if any.
   Read-only. p_recon is the open reconciliation being worked on; its own ticks come back with cleared_in set to it. */
create or replace function acc_recon_candidate_lines(p_account text, p_to date, p_recon uuid default null) returns jsonb language plpgsql stable as $$
declare v_rows jsonb; v_book numeric; v_n bigint;
begin
  if p_account is null or btrim(p_account) = '' then raise exception 'ACC:ACCOUNT_REQUIRED'; end if;
  if p_to is null then raise exception 'ACC:INVALID_DATE'; end if;
  select coalesce(sum(l.debit - l.credit), 0), count(*) into v_book, v_n
    from acc_ledger_eligible_lines(null) l where l.account_code = p_account and l.entry_date <= p_to;
  select coalesce(jsonb_agg(x order by x.entry_date, x.entry_order, x.line_seq), '[]'::jsonb) into v_rows from (
    select l.src, l.entry_key, l.line_key, l.entry_date, l.entry_no, l.reference, coalesce(nullif(l.line_description, ''), l.entry_description) as description,
           l.debit, l.credit, l.entry_order, l.line_seq, c.reconciliation_id as cleared_in
      from acc_ledger_eligible_lines(null) l
      left join acc_bank_reconciliation_lines c on c.src = l.src and c.entry_key = l.entry_key and c.line_key = l.line_key
     where l.account_code = p_account and l.entry_date <= p_to
       and (c.reconciliation_id is null or c.reconciliation_id = p_recon)
     order by l.entry_date, l.entry_order, l.line_seq
     limit 5000) x;
  return jsonb_build_object('account_code', p_account, 'date_to', p_to, 'book_balance', v_book, 'line_count', v_n, 'rows', v_rows, 'truncated', v_n > 5000 and jsonb_array_length(v_rows) >= 5000);
end $$;

alter table acc_bank_reconciliations enable row level security;
alter table acc_bank_reconciliation_lines enable row level security;
alter table acc_bank_recon_audit enable row level security;

do $$
declare r text; t text;
begin
  foreach t in array array['acc_bank_reconciliations', 'acc_bank_reconciliation_lines', 'acc_bank_recon_audit'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
  end loop;
  execute 'revoke all on function public.acc_recon_candidate_lines(text, date, uuid) from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.acc_recon_candidate_lines(text, date, uuid) from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.acc_bank_reconciliations, public.acc_bank_reconciliation_lines to service_role;
    grant select, insert on public.acc_bank_recon_audit to service_role;
    grant usage, select on all sequences in schema public to service_role;
    grant execute on function public.acc_recon_candidate_lines(text, date, uuid) to service_role;
  end if;
end $$;

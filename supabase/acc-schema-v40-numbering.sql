-- v40: document numbering settings. The numbers themselves are already issued gap-free by acc_next_document_number
-- (v05). This adds the one controlled way to move a counter: raise it, atomically, never lower it, so a number can
-- never be issued twice. A counter is moved up, for example, to continue a paper book or to leave room after numbers
-- issued by hand. Every move is written to an append-only audit table.
-- Additive: one table and one function. Nothing existing is changed and no number is issued.
-- Rollback: drop function if exists acc_advance_document_sequence(text, integer, bigint, uuid, text);
--           drop table if exists acc_numbering_audit;

create table if not exists acc_numbering_audit (
  id       bigint generated always as identity primary key,
  doc_type text not null,
  seq_year integer not null,
  action   text not null,
  old_no   bigint,
  new_no   bigint,
  reason   text,
  actor    uuid,
  at       timestamptz not null default now()
);
create index if not exists acc_numbering_audit_at_idx on acc_numbering_audit (at);

create or replace function acc_numbering_audit_guard() returns trigger language plpgsql as $$
begin raise exception 'ACC:AUDIT_APPEND_ONLY'; end $$;
drop trigger if exists acc_numbering_audit_guard_trg on acc_numbering_audit;
create trigger acc_numbering_audit_guard_trg before update or delete on acc_numbering_audit
  for each row execute function acc_numbering_audit_guard();

/* Raises the last issued number of one document type and year to p_last_no. The next number issued is p_last_no + 1.
   The counter row is locked while it is read, so a number being issued at the same moment cannot be passed over or
   repeated. A value not above the current counter is refused (ACC:NOT_HIGHER). */
create or replace function acc_advance_document_sequence(p_type text, p_year integer, p_last_no bigint, p_actor uuid, p_reason text)
returns bigint language plpgsql as $$
declare v_old bigint;
begin
  if p_type is null or p_type !~ '^[a-z_]{2,40}$' then raise exception 'ACC:INVALID_DOC_TYPE'; end if;
  if p_year is null or p_year < 2000 or p_year > 2100 then raise exception 'ACC:INVALID_YEAR'; end if;
  if p_last_no is null or p_last_no < 1 or p_last_no > 99999999 then raise exception 'ACC:INVALID_NUMBER'; end if;
  if btrim(coalesce(p_reason, '')) = '' then raise exception 'ACC:REASON_REQUIRED'; end if;
  insert into acc_document_sequences (doc_type, seq_year, last_no) values (p_type, p_year, 0) on conflict (doc_type, seq_year) do nothing;
  select last_no into v_old from acc_document_sequences where doc_type = p_type and seq_year = p_year for update;
  if p_last_no <= v_old then raise exception 'ACC:NOT_HIGHER'; end if;
  update acc_document_sequences set last_no = p_last_no where doc_type = p_type and seq_year = p_year;
  insert into acc_numbering_audit (doc_type, seq_year, action, old_no, new_no, reason, actor)
    values (p_type, p_year, 'advance', v_old, p_last_no, btrim(p_reason), p_actor);
  return p_last_no;
end $$;

alter table acc_numbering_audit enable row level security;

do $$
declare r text;
begin
  revoke all on public.acc_numbering_audit from public;
  execute 'revoke all on function public.acc_advance_document_sequence(text, integer, bigint, uuid, text) from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.acc_numbering_audit from %I', r);
      execute format('revoke all on function public.acc_advance_document_sequence(text, integer, bigint, uuid, text) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert on public.acc_numbering_audit to service_role;
    grant usage, select on all sequences in schema public to service_role;
    grant select on public.acc_document_sequences to service_role;
    grant execute on function public.acc_advance_document_sequence(text, integer, bigint, uuid, text) to service_role;
  end if;
end $$;

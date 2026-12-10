-- erp-schema-v02-journal-status.sql
-- SmartERP general-ledger copy (erp_smartlife_journal_entries / erp_smartlife_journal_lines).
-- Additive only. Safe to run more than once.
--
-- Why:
--   1. The copy stored draft (unposted) entries with nothing to tell them apart from posted
--      ones, so a balance computed from the copy included entries the ERP's own statements
--      leave out.  ->  posting_status.
--   2. The sync wrote an entry and its lines as two separate upserts keyed on line_index. An
--      entry that came back with FEWER lines kept its old higher-numbered lines (one stored
--      entry no longer balanced because of exactly that), and an entry deleted in the ERP was
--      never removed.  ->  erp_smartlife_replace_journal_entries(): one transaction that
--      replaces each entry together with its lines and removes the entries the caller has
--      proved are gone.
--
-- apps/shared/journalEntries.js calls the function when it exists and falls back to a
-- non-transactional equivalent when it does not, so this file and the code can be released in
-- either order.

alter table public.erp_smartlife_journal_entries
  add column if not exists posting_status text;

comment on column public.erp_smartlife_journal_entries.posting_status is
  'posted | unposted as reported by the source; NULL = the source did not report a posting state for this entry. Ledger reports must leave out ''unposted''.';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'erp_smartlife_journal_entries_posting_status_check'
      and conrelid = 'public.erp_smartlife_journal_entries'::regclass
  ) then
    alter table public.erp_smartlife_journal_entries
      add constraint erp_smartlife_journal_entries_posting_status_check
      check (posting_status is null or posting_status in ('posted', 'unposted'));
  end if;
end $$;

create index if not exists idx_sl_journal_entries_unposted
  on public.erp_smartlife_journal_entries (tenant_id, source_system, entry_id)
  where posting_status = 'unposted';

-- Replaces a batch of entries WITH their lines, and removes the listed entries with theirs,
-- in one transaction: either the whole batch is applied or none of it.
--   p_entries           jsonb array of header rows (same keys as the table columns)
--   p_lines             jsonb array of line rows; every line must belong to an entry in p_entries
--   p_remove_entry_ids  entry ids the caller has confirmed no longer exist in the source
-- An entry's stored uuid (id) is kept when it is replaced. A posting_status the source did not
-- report (NULL) never overwrites one already stored.
create or replace function public.erp_smartlife_replace_journal_entries(
  p_tenant_id text,
  p_source_system text,
  p_entries jsonb,
  p_lines jsonb,
  p_remove_entry_ids text[]
) returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_entries jsonb := coalesce(p_entries, '[]'::jsonb);
  v_lines jsonb := coalesce(p_lines, '[]'::jsonb);
  v_remove text[] := coalesce(p_remove_entry_ids, '{}'::text[]);
  v_ids text[];
  v_entries_written integer := 0;
  v_lines_written integer := 0;
  v_entries_removed integer := 0;
begin
  if p_tenant_id is null or p_tenant_id = '' or p_source_system is null or p_source_system = '' then
    raise exception 'tenant and source system are required';
  end if;
  if jsonb_typeof(v_entries) <> 'array' or jsonb_typeof(v_lines) <> 'array' then
    raise exception 'entries and lines must be JSON arrays';
  end if;

  select coalesce(array_agg(e->>'entry_id'), '{}'::text[]) into v_ids
  from jsonb_array_elements(v_entries) e;

  if exists (select 1 from unnest(v_ids) i where i is null or i = '') then
    raise exception 'every entry needs an entry_id';
  end if;
  if (select count(distinct i) from unnest(v_ids) i) <> coalesce(array_length(v_ids, 1), 0) then
    raise exception 'an entry_id appears twice in one batch';
  end if;
  if v_ids && v_remove then
    raise exception 'an entry cannot be replaced and removed in the same batch';
  end if;
  if exists (
    select 1 from jsonb_array_elements(v_lines) l
    where (l->>'entry_id') is null or not ((l->>'entry_id') = any (v_ids))
  ) then
    raise exception 'a line belongs to an entry that is not in this batch';
  end if;

  delete from erp_smartlife_journal_lines
  where tenant_id = p_tenant_id and source_system = p_source_system
    and (entry_id = any (v_ids) or entry_id = any (v_remove));

  delete from erp_smartlife_journal_entries
  where tenant_id = p_tenant_id and source_system = p_source_system
    and entry_id = any (v_remove);
  get diagnostics v_entries_removed = row_count;

  insert into erp_smartlife_journal_entries (
    tenant_id, source_system, entry_id, entry_number, entry_date, entry_datetime, entry_type,
    description, reference_number, branch_id, branch_name, fiscal_year, related_id,
    posting_status, raw_payload, last_synced_at
  )
  select p_tenant_id, p_source_system, x.entry_id, x.entry_number, x.entry_date, x.entry_datetime, x.entry_type,
         x.description, x.reference_number, x.branch_id, x.branch_name, x.fiscal_year, x.related_id,
         x.posting_status, coalesce(x.raw_payload, '{}'::jsonb), coalesce(x.last_synced_at, now())
  from jsonb_to_recordset(v_entries) as x(
    entry_id text, entry_number text, entry_date date, entry_datetime timestamptz, entry_type text,
    description text, reference_number text, branch_id text, branch_name text, fiscal_year text,
    related_id text, posting_status text, raw_payload jsonb, last_synced_at timestamptz
  )
  on conflict (tenant_id, source_system, entry_id) do update set
    entry_number = excluded.entry_number,
    entry_date = excluded.entry_date,
    entry_datetime = excluded.entry_datetime,
    entry_type = excluded.entry_type,
    description = excluded.description,
    reference_number = excluded.reference_number,
    branch_id = excluded.branch_id,
    branch_name = excluded.branch_name,
    fiscal_year = excluded.fiscal_year,
    related_id = excluded.related_id,
    posting_status = coalesce(excluded.posting_status, erp_smartlife_journal_entries.posting_status),
    raw_payload = excluded.raw_payload,
    last_synced_at = excluded.last_synced_at;
  get diagnostics v_entries_written = row_count;

  insert into erp_smartlife_journal_lines (
    tenant_id, source_system, entry_id, line_index, side, value, account_id, account_number,
    account_name, cost_center_id, cost_center_name, cost_center_number, statement, branch_id
  )
  select p_tenant_id, p_source_system, x.entry_id, x.line_index, x.side, coalesce(x.value, 0), x.account_id, x.account_number,
         x.account_name, x.cost_center_id, x.cost_center_name, x.cost_center_number, x.statement, x.branch_id
  from jsonb_to_recordset(v_lines) as x(
    entry_id text, line_index integer, side text, value numeric, account_id text, account_number text,
    account_name text, cost_center_id text, cost_center_name text, cost_center_number text,
    statement text, branch_id text
  );
  get diagnostics v_lines_written = row_count;

  return jsonb_build_object(
    'entries_written', v_entries_written,
    'lines_written', v_lines_written,
    'entries_removed', v_entries_removed
  );
end;
$$;

comment on function public.erp_smartlife_replace_journal_entries(text, text, jsonb, jsonb, text[]) is
  'Atomic replace of SmartERP journal entries with their lines, plus removal of entries confirmed gone. Server-side sync only.';

-- Server-side only: the sync runs with the service role. No browser role may call it.
revoke all on function public.erp_smartlife_replace_journal_entries(text, text, jsonb, jsonb, text[]) from public;
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function public.erp_smartlife_replace_journal_entries(text, text, jsonb, jsonb, text[]) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on function public.erp_smartlife_replace_journal_entries(text, text, jsonb, jsonb, text[]) from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function public.erp_smartlife_replace_journal_entries(text, text, jsonb, jsonb, text[]) to service_role;
  end if;
end $$;

-- Make the new column and function visible to the API layer without a restart.
notify pgrst, 'reload schema';

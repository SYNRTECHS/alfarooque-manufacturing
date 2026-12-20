-- Accounting v32: ledger core. Chart of accounts tree and maintenance, account statements over both ledgers, one
-- journal entry in full, recurring journal templates, and cost centres with their statement.
--
-- Additive and re-runnable. Run after v05-v28 (it reads v18's chart columns, v23's acc_report_entry and v25's
-- vouchers). After applying on Supabase, RE-RUN acc-schema-v20-function-grants.sql (the access block at the end of this
-- file already does the same for the objects below, by exact signature).
-- No imported row (erp_smartlife_*, erp_financial_source_records, crm_record_mappings) is written by this file or by its
-- functions. Nothing is posted by any function here: copies, corrections and recurring templates create DRAFT journal
-- vouchers through acc_save_voucher (v25); a correction reverses through acc_reverse_voucher (v25).
--
-- What it adds
--   acc_chart_of_accounts.branch_id, .currency     branch an account belongs to (null = every branch) and its currency.
--   acc_journal_lines.cost_center_id                the cost centre of a native ledger line (nullable; the posting
--                                                   functions of v05-v25 do not fill it yet, see the note below).
--   acc_cost_centers (exists since inv-schema-v02)  gains name_ar, parent_id, branch_id, description, source columns,
--                                                   local_edits, archived_at/by, updated_at.
--   acc_ledger_audit             every structural change made here: actor, reason, before/after.
--   acc_journal_approvals        approval of a draft journal voucher, valid for the version that was approved.
--   acc_recurring_journals, acc_recurring_journal_runs   templates and the drafts generated from them.
--   acc_ledger_all_lines         view: every ledger line of both ledgers with branch, time, cost centre and author.
--   functions                    see the section headers below; all SECURITY INVOKER.
--
-- Ledger rules (single definition: acc_ledger_eligible_lines and acc_ledger_year_opening)
--   Imported ledger: posted entries only (posting_status distinct from 'unposted'), dated before the cutover date when one
--     is set. SmartLife closes a fiscal year through the next year's opening entry ('open_dailymove'), which restates
--     every balance. The balance of an account on a date is therefore: the latest year-opening entry on or before that
--     date + the imported lines from that entry's date up to the date + every native line up to the date. Imported
--     lines before the latest year opening are never added (that would count a year twice).
--   Native ledger: posted entries. The native opening-balance entry (and its reversal) restates the imported closing
--     balances at the cutover, so it is never used together with the imported ledger.
--   Branch filter: imported lines carry SmartLife's branch; native lines carry none, so a branch filter leaves them out
--     and the answer says so (native_excluded_by_branch).
--   Amounts are summed as stored (numeric, up to SmartLife's own decimals); nothing is rounded here.
--
-- Cost centre on native lines: acc_voucher_lines.cost_center_id (v25) is still not copied to acc_journal_lines by
-- acc_post_voucher; doing so means re-creating v25's posting function and is left to its own change (gap list RG9).
-- Until then acc_cost_center_lines takes the centre from the voucher line of a posted voucher whose ledger lines carry
-- none (and its reversal, sides swapped), so no native amount assigned to a centre is lost; the cost-centre statement
-- also reports native P/L lines that carry no centre at all. Copy and correction keep the voucher lines' centres.
-- Openings: every year-opening entry of the old system dated on one day counts as one opening; the native opening
-- entry in force at the cutover (acc_opening_balances, not reversed) is an opening too. An opening restarts only the
-- restated part of a balance (imported lines and openings), never the native lines, so an account with imported
-- history, the cutover opening and native lines is never counted twice, also when the opening moves balances to other
-- accounts (control accounts): those accounts restart at what the opening states. A branch filter shows imported lines
-- of that branch only (native lines carry no branch), and then the native opening is not an opening.
-- Cost centre of native lines: acc_ledger_sync_voucher_cost_centers copies the centre of a voucher's account lines to
-- its ledger lines at posting and to the reversal's lines at reversal (trigger on acc_vouchers), and backfills vouchers
-- posted earlier. Every report reads that one allocation per ledger line.
--
-- Rollback (nothing here posts; drafts created through these functions are ordinary v25 drafts):
--   drop function if exists acc_cost_center_statement(text, date, date, text, boolean), acc_cost_center_list(date, date, text), acc_cost_center_lines(text),
--     acc_ledger_journal_approval(uuid), acc_cost_center_reconciliation(date, date, text), acc_ledger_voucher_cost_center_trigger(),
--     acc_ledger_entry_list(date, date, text, text, integer, integer), acc_ledger_sync_reversal_cost_centers(uuid, uuid), acc_ledger_sync_voucher_cost_centers(uuid), acc_ledger_reset_date(date, text), acc_ledger_active_opening();
--   drop trigger if exists acc_vouchers_cost_center_sync on acc_vouchers;
--     acc_import_cost_centers_from_source(uuid), acc_cost_center_archive(uuid, boolean, text, uuid), acc_cost_center_save(jsonb, uuid),
--     acc_recurring_generate(uuid, date, uuid), acc_recurring_set_status(uuid, text, uuid), acc_recurring_save(jsonb, uuid),
--     acc_recurring_occurrence(date, text, integer, integer), acc_recurring_assert_lines(jsonb),
--     acc_ledger_correct_journal(uuid, text, integer, date, text, uuid), acc_ledger_approve_journal(uuid, integer, text, uuid),
--     acc_ledger_copy_entry(text, text, text, uuid), acc_ledger_entry(text, text), acc_ledger_account_statement(text, date, date, text, boolean),
--     acc_ledger_delete_account(uuid, text, uuid), acc_ledger_set_account_active(uuid, boolean, text, uuid),
--     acc_ledger_save_account(jsonb, uuid), acc_ledger_next_account_number(uuid), acc_ledger_account_usage(uuid),
--     acc_chart_integrity(), acc_ledger_chart(date, text), acc_ledger_balances(date, text), acc_ledger_balance_of(text[], date, text),
--     acc_ledger_year_opening(date), acc_ledger_eligible_lines(text), acc_ledger_cutover();
--   drop view if exists acc_ledger_all_lines;
--   drop table if exists acc_recurring_journal_runs, acc_recurring_journals, acc_journal_approvals, acc_ledger_audit;
--   Added columns are nullable or defaulted and can stay.

begin;

-- ------------------------------------------------------------------ structure
alter table acc_chart_of_accounts
  add column if not exists branch_id text,
  add column if not exists currency text not null default 'SAR';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'acc_coa_currency_chk' and conrelid = 'acc_chart_of_accounts'::regclass) then
    alter table acc_chart_of_accounts add constraint acc_coa_currency_chk check (currency ~ '^[A-Z]{3}$');
  end if;
end $$;
comment on column acc_chart_of_accounts.branch_id is 'SmartLife branch id the account belongs to (v32). Null = every branch.';
comment on column acc_chart_of_accounts.currency is 'Currency of the account (v32). The books are kept in SAR.';

-- The table exists in production since inv-schema-v02 (no rows); created here only where that file was never applied.
create table if not exists acc_cost_centers (
  id         uuid primary key default gen_random_uuid(),
  code       text unique,
  name       text not null,
  cc_type    text check (cc_type in ('department', 'project', 'warehouse', 'other')) default 'department',
  is_active  boolean not null default true,
  created_at timestamptz not null default now()
);
alter table acc_cost_centers
  add column if not exists name_ar text,
  add column if not exists parent_id uuid references acc_cost_centers(id),
  add column if not exists branch_id text,
  add column if not exists description text,
  add column if not exists source_system text,
  add column if not exists source_id text,
  add column if not exists source_number text,
  add column if not exists local_edits text[] not null default '{}'::text[],
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid,
  add column if not exists created_by uuid,
  add column if not exists updated_at timestamptz not null default now();
create unique index if not exists acc_cost_centers_source_uk on acc_cost_centers (source_system, source_id) where source_system is not null;
create index if not exists acc_cost_centers_parent_idx on acc_cost_centers (parent_id);
alter table acc_cost_centers enable row level security;
comment on table acc_cost_centers is 'Cost centres (v32 master): created here or imported from SmartLife (code = SmartLife number). Archived, never deleted.';

alter table acc_journal_lines add column if not exists cost_center_id uuid references acc_cost_centers(id);
create index if not exists acc_journal_lines_cost_center_idx on acc_journal_lines (cost_center_id) where cost_center_id is not null;

create table if not exists acc_ledger_audit (
  id      bigint generated always as identity primary key,
  area    text not null check (area in ('account', 'cost_center', 'recurring', 'journal')),
  action  text not null,
  ref     text,
  actor   uuid,
  reason  text,
  detail  jsonb not null default '{}'::jsonb,
  at      timestamptz not null default now()
);
create index if not exists acc_ledger_audit_ref_idx on acc_ledger_audit (area, ref, at);
alter table acc_ledger_audit enable row level security;

create table if not exists acc_journal_approvals (
  voucher_id        uuid primary key references acc_vouchers(id) on delete cascade,
  approved_version  integer not null,
  approved_by       uuid,
  approved_at       timestamptz not null default now(),
  note              text check (note is null or length(note) <= 500)
);
alter table acc_journal_approvals enable row level security;
comment on table acc_journal_approvals is 'Approval of a draft journal voucher (v32). Valid only while the voucher still has approved_version; any edit makes it stale.';

create table if not exists acc_recurring_journals (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (btrim(name) <> '' and length(name) <= 120),
  description     text check (description is null or length(description) <= 500),
  reference       text check (reference is null or length(reference) <= 120),
  frequency       text not null check (frequency in ('daily', 'weekly', 'monthly', 'quarterly', 'yearly')),
  interval_count  integer not null default 1 check (interval_count between 1 and 12),
  start_date      date not null,
  end_date        date,
  max_runs        integer check (max_runs is null or max_runs between 1 and 1000),
  runs_done       integer not null default 0 check (runs_done >= 0),
  status          text not null default 'active' check (status in ('active', 'paused', 'ended')),
  lines           jsonb not null check (jsonb_typeof(lines) = 'array'),
  version         integer not null default 1,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint acc_recurring_journals_dates_chk check (end_date is null or end_date >= start_date)
);
create table if not exists acc_recurring_journal_runs (
  id            uuid primary key default gen_random_uuid(),
  template_id   uuid not null references acc_recurring_journals(id) on delete cascade,
  occurrence    integer not null,
  run_date      date not null,
  voucher_id    uuid references acc_vouchers(id) on delete set null,
  generated_by  uuid,
  generated_at  timestamptz not null default now(),
  unique (template_id, occurrence)
);
alter table acc_recurring_journals enable row level security;
alter table acc_recurring_journal_runs enable row level security;
comment on table acc_recurring_journals is 'Recurring journal templates (v32). Drafts are generated on request only (acc_recurring_generate); nothing runs in the background and nothing is posted.';

-- ------------------------------------------------------------------ every ledger line, one shape
create or replace view public.acc_ledger_all_lines
with (security_invoker = true) as
select 'native'::text as src, e.id::text as entry_key, e.entry_date, coalesce(e.posted_at, e.created_at) as entry_time,
       e.journal_number as entry_no, coalesce(e.source_type, 'manual') as entry_kind,
       false as is_year_opening,
       coalesce(e.source_type, '') in ('opening_balance', 'opening_balance_reversal') as is_native_opening,
       e.reference, e.description as entry_description, e.source_id::text as source_ref,
       c.account_code, c.name as account_name, c.name_ar as account_name_ar, l.description as line_description,
       l.debit::numeric as debit, l.credit::numeric as credit,
       l.cost_center_id::text as cost_center_id, cc.code as cost_center_number, cc.name as cost_center_name,
       null::text as branch_id, null::text as branch_name, u.email::text as created_by,
       extract(epoch from e.created_at)::numeric as entry_order,
       (case when l.debit <> 0 then 0 else 1 end)::numeric as line_seq, l.id::text as line_key
  from public.acc_journal_lines l
  join public.acc_journal_entries e on e.id = l.entry_id
  join public.acc_chart_of_accounts c on c.id = l.account_id
  left join public.acc_cost_centers cc on cc.id = l.cost_center_id
  left join public.platform_users u on u.id = e.created_by
 where e.status = 'Posted'
union all
select 'imported'::text, e.entry_id, e.entry_date, e.entry_datetime, e.entry_number, coalesce(e.entry_type, 'unknown'),
       coalesce(e.entry_type = 'open_dailymove', false), false,
       e.reference_number, e.description, e.related_id,
       coalesce(l.account_number, ''), l.account_name, null::text, l.statement,
       case when l.side = 'debit' then l.value else 0 end, case when l.side = 'credit' then l.value else 0 end,
       nullif(nullif(btrim(l.cost_center_id), ''), '0'), nullif(nullif(btrim(l.cost_center_number), ''), '0'), nullif(btrim(l.cost_center_name), ''),
       coalesce(nullif(l.branch_id, ''), e.branch_id), e.branch_name, e.raw_payload->>'created_by',
       e.entry_seq::numeric, l.line_index::numeric, l.id::text
  from public.erp_smartlife_journal_lines l
  join public.erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
 where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
   and e.posting_status is distinct from 'unposted';
comment on view public.acc_ledger_all_lines is
  'Posted ledger lines of the native books and of the imported SmartLife ledger copy, with branch, time, cost centre and author (v32). Read-only. Use acc_ledger_eligible_lines, which applies the cutover rule.';

-- The cutover date, read as the posting functions of v25 read it (order by id): the date a voucher is checked against
-- is the date every report here uses. (acc_settings holds one row; v18 and v23 order by updated_at, which gives the
-- same row then.)
create or replace function acc_ledger_cutover() returns date language sql stable as $$
  select cutover_date from acc_settings order by id limit 1
$$;

-- The native opening-balance entry in force (acc_opening_balances, v18), or null. A reversed opening and its reversal
-- are never used (they cancel each other and are excluded as opening entries).
create or replace function acc_ledger_active_opening() returns table (entry_id uuid, entry_date date) language sql stable as $$
  select e.id, e.entry_date from acc_opening_balances o join acc_journal_entries e on e.id = o.entry_id
   where o.reversed_at is null and e.status = 'Posted'
   order by o.posted_at desc limit 1
$$;

-- The lines a balance or statement may use (see the rules at the top). p_branch: a branch id of the old system, or null.
-- The native opening entry in force is returned as an opening line (is_year_opening = true): like a year opening of the
-- old system it restates the balances, so it restarts the restated part of every balance instead of adding to it.
-- Native lines carry no branch, so a branch filter leaves them out, the opening included.
create or replace function acc_ledger_eligible_lines(p_branch text default null) returns setof acc_ledger_all_lines language sql stable as $$
  select l.* from public.acc_ledger_all_lines l
   where (l.src = 'imported' and l.entry_date < coalesce(acc_ledger_cutover(), 'infinity'::date)
          and (nullif(btrim(p_branch), '') is null or l.branch_id = btrim(p_branch)))
      or (l.src = 'native' and not l.is_native_opening and nullif(btrim(p_branch), '') is null)
  union all
  select l.src, l.entry_key, l.entry_date, l.entry_time, l.entry_no, l.entry_kind, true, l.is_native_opening, l.reference, l.entry_description,
         l.source_ref, l.account_code, l.account_name, l.account_name_ar, l.line_description, l.debit, l.credit, l.cost_center_id,
         l.cost_center_number, l.cost_center_name, l.branch_id, l.branch_name, l.created_by, l.entry_order, l.line_seq, l.line_key
    from public.acc_ledger_all_lines l join acc_ledger_active_opening() o on o.entry_id::text = l.entry_key
   where l.src = 'native' and nullif(btrim(p_branch), '') is null
$$;

-- The latest restating opening on or before p_date: a year opening of the old system (before the cutover), or the
-- native opening entry in force (no branch filter). Every opening entry dated on that day counts as one opening.
create or replace function acc_ledger_reset_date(p_date date, p_branch text default null) returns date language sql stable as $$
  select max(d) from (
    select e.entry_date as d from erp_smartlife_journal_entries e
     where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.entry_type = 'open_dailymove'
       and e.posting_status is distinct from 'unposted' and e.entry_date <= p_date
       and e.entry_date < coalesce(acc_ledger_cutover(), 'infinity'::date)
    union all
    select o.entry_date from acc_ledger_active_opening() o where o.entry_date <= p_date and nullif(btrim(p_branch), '') is null) x
$$;

-- Kept for callers of the first version: the reset date without a branch filter.
create or replace function acc_ledger_year_opening(p_date date) returns date language sql stable as $$
  select acc_ledger_reset_date(p_date, null)
$$;

-- Balance (debit - credit) of a set of account numbers at the end of p_date: the latest opening (all its entries) and
-- the restated lines from that day, plus every native line that is not an opening (never restarted).
create or replace function acc_ledger_balance_of(p_codes text[], p_date date, p_branch text default null) returns numeric language sql stable as $$
  with y as (select acc_ledger_reset_date(p_date, p_branch) as d)
  select coalesce(sum(l.debit - l.credit), 0)
    from acc_ledger_eligible_lines(p_branch) l cross join y
   where l.account_code = any (p_codes) and l.entry_date <= p_date
     and ((l.src = 'native' and not l.is_year_opening) or y.d is null or l.entry_date >= y.d)
     and (not l.is_year_opening or y.d is null or l.entry_date = y.d)
$$;

-- Own figures of every account number at the end of p_as_of: balance, and debit/credit movement since the latest
-- opening (the opening itself not counted as movement). Keyed by account number; parents are totalled by the app.
create or replace function acc_ledger_balances(p_as_of date, p_branch text default null) returns jsonb language sql stable as $$
  with y as (select acc_ledger_reset_date(p_as_of, p_branch) as d),
  s as (
    select l.account_code, max(l.account_name) as name,
           sum(l.debit - l.credit) as balance,
           sum(case when l.is_year_opening then 0 else l.debit end) as debit,
           sum(case when l.is_year_opening then 0 else l.credit end) as credit,
           count(*) as lines
      from acc_ledger_eligible_lines(p_branch) l cross join y
     where l.entry_date <= p_as_of
       and ((l.src = 'native' and not l.is_year_opening) or y.d is null or l.entry_date >= y.d)
       and (not l.is_year_opening or y.d is null or l.entry_date = y.d)
     group by l.account_code)
  select coalesce(jsonb_object_agg(account_code, jsonb_build_object('balance', balance, 'debit', debit, 'credit', credit, 'lines', lines, 'name', name)), '{}'::jsonb)
    from s
$$;

-- ------------------------------------------------------------------ chart: tree data and integrity
create or replace function acc_ledger_chart(p_as_of date default current_date, p_branch text default null) returns jsonb language plpgsql stable as $$
declare v_as_of date := coalesce(p_as_of, current_date); v_bal jsonb; v_accounts jsonb; v_missing jsonb; v_branches jsonb;
begin
  v_bal := acc_ledger_balances(v_as_of, p_branch);
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id, 'account_code', c.account_code, 'name', c.name, 'name_ar', c.name_ar, 'account_type', c.account_type,
           'parent_id', c.parent_id, 'is_postable', c.is_postable, 'is_active', c.is_active, 'branch_id', c.branch_id, 'currency', c.currency,
           'description', c.description, 'source_system', c.source_system, 'source_account_number', c.source_account_number,
           'own', v_bal->c.account_code) order by c.account_code collate "C"), '[]'::jsonb)
    into v_accounts from acc_chart_of_accounts c;
  -- Account numbers that carry ledger lines but are not in the chart: shown, never hidden.
  select coalesce(jsonb_agg(jsonb_build_object('account_code', k.key, 'name', k.value->>'name', 'own', k.value) order by k.key), '[]'::jsonb)
    into v_missing from jsonb_each(v_bal) k
   where not exists (select 1 from acc_chart_of_accounts c where c.account_code = k.key);
  select coalesce(jsonb_agg(jsonb_build_object('id', b.branch_id, 'name', b.branch_name) order by b.branch_id), '[]'::jsonb) into v_branches
    from (select distinct e.branch_id, max(e.branch_name) over (partition by e.branch_id) as branch_name
            from erp_smartlife_journal_entries e where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and nullif(e.branch_id, '') is not null) b;
  return jsonb_build_object('as_of', v_as_of, 'branch', nullif(btrim(p_branch), ''), 'cutover_date', acc_ledger_cutover(),
    'year_opening', acc_ledger_year_opening(v_as_of), 'native_excluded_by_branch', nullif(btrim(p_branch), '') is not null,
    'accounts', v_accounts, 'not_in_chart', v_missing, 'branches', v_branches);
end $$;

-- Read-only check of the chart: every imported account present once, parents as SmartLife states them, no cycles.
create or replace function acc_chart_integrity() returns jsonb language plpgsql stable as $$
declare v jsonb; v_meta boolean := to_regclass('public.acc_source_chart_meta') is not null;
        v_meta_rows bigint := 0; v_meta_missing bigint := 0; v_parent_mismatch bigint := 0; v_parent_unknown bigint := 0; v_samples jsonb := '[]'::jsonb;
        v_failures jsonb; v_warnings jsonb; v_root_moved bigint := 0; v_unreached bigint;
begin
  if v_meta then
    execute $q$select count(*) from acc_source_chart_meta where source_system = 'smartlife'$q$ into v_meta_rows;
    execute $q$select count(*) from acc_source_chart_meta m where m.source_system = 'smartlife'
                 and not exists (select 1 from acc_chart_of_accounts c where c.account_code = m.account_number)$q$ into v_meta_missing;
    -- SmartLife's own parent (by its account id) against the parent held here.
    execute $q$
      with x as (
        select m.account_number, m.source_parent_id, c.parent_id, pm.account_number as expected_parent_code, pc.account_code as actual_parent_code
          from acc_source_chart_meta m
          join acc_chart_of_accounts c on c.account_code = m.account_number
          left join acc_source_chart_meta pm on pm.source_system = 'smartlife' and pm.source_account_id = m.source_parent_id
          left join acc_chart_of_accounts pc on pc.id = c.parent_id
         where m.source_system = 'smartlife' and nullif(m.source_parent_id, '') is not null and m.source_parent_id <> '0')
      select count(*) filter (where expected_parent_code is not null and actual_parent_code is distinct from expected_parent_code),
             count(*) filter (where expected_parent_code is null),
             coalesce(jsonb_agg(jsonb_build_object('account_code', account_number, 'expected_parent', expected_parent_code, 'actual_parent', actual_parent_code))
                      filter (where expected_parent_code is not null and actual_parent_code is distinct from expected_parent_code), '[]'::jsonb)
        from x$q$ into v_parent_mismatch, v_parent_unknown, v_samples;
    -- A top-level account of the old system must be top-level here too.
    execute $q$select count(*) from acc_source_chart_meta m join acc_chart_of_accounts c on c.account_code = m.account_number
                where m.source_system = 'smartlife' and (nullif(m.source_parent_id, '') is null or m.source_parent_id = '0') and c.parent_id is not null$q$
       into v_root_moved;
  end if;
  -- Accounts that never reach a top-level account (or an orphan) walking UP their parents: on a cycle or below one.
  -- Walking up with set semantics ends on its own, whatever the depth, so a deep valid chart is never taken for a cycle.
  with recursive up as (
    select c.id as start, c.parent_id as cur from acc_chart_of_accounts c
    union
    select u.start, p.parent_id from up u join acc_chart_of_accounts p on p.id = u.cur)
  select count(*) into v_unreached from acc_chart_of_accounts c
   where not exists (select 1 from up u where u.start = c.id and (u.cur is null or not exists (select 1 from acc_chart_of_accounts x where x.id = u.cur)));
  -- Walk down from every root and every orphan (an account whose parent row is missing). A node met again on its own
  -- path is a cycle and stops there. There is no depth limit other than a safety bound, which is reported when reached.
  with recursive walk as (
    select c.id, c.parent_id, array[c.id] as path, 1 as depth, false as cycle
      from acc_chart_of_accounts c
     where c.parent_id is null or not exists (select 1 from acc_chart_of_accounts p where p.id = c.parent_id)
    union all
    select c.id, c.parent_id, w.path || c.id, w.depth + 1, c.id = any (w.path)
      from acc_chart_of_accounts c join walk w on c.parent_id = w.id where not w.cycle and w.depth < 10000)
  select jsonb_build_object(
    'accounts', (select count(*) from acc_chart_of_accounts),
    'imported_accounts', (select count(*) from acc_chart_of_accounts where source_system = 'smartlife'),
    'source_accounts', v_meta_rows, 'source_metadata_available', v_meta,
    'source_missing_in_chart', v_meta_missing,
    'duplicate_numbers', (select count(*) from (select account_code from acc_chart_of_accounts group by 1 having count(*) > 1) d),
    'duplicate_source_numbers', (select count(*) from (select source_account_number from acc_chart_of_accounts where source_system = 'smartlife' group by 1 having count(*) > 1) d),
    'roots', (select count(*) from acc_chart_of_accounts where parent_id is null),
    'orphans', (select count(*) from acc_chart_of_accounts c where c.parent_id is not null and not exists (select 1 from acc_chart_of_accounts p where p.id = c.parent_id)),
    'self_parent', (select count(*) from acc_chart_of_accounts where parent_id = id),
    'reachable_from_roots', (select count(distinct id) from walk where not cycle),
    'in_cycles', v_unreached,
    'max_depth', (select coalesce(max(depth), 0) from walk where not cycle),
    'depth_limit_reached', exists (select 1 from walk where depth >= 10000),
    'parent_mismatches', v_parent_mismatch + v_root_moved, 'source_roots_with_parent', v_root_moved, 'parent_mismatch_samples', (select coalesce(jsonb_agg(s), '[]'::jsonb) from (select s from jsonb_array_elements(v_samples) s limit 20) z),
    'source_parent_not_in_source', v_parent_unknown,
    'headings', (select count(*) from acc_chart_of_accounts where not is_postable),
    'without_type', (select count(*) from acc_chart_of_accounts where account_type is null),
    'ledger_numbers_not_in_chart', (select count(distinct coalesce(l.account_number, '')) from erp_smartlife_journal_lines l
                                     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
                                       and not exists (select 1 from acc_chart_of_accounts c where c.account_code = coalesce(l.account_number, ''))),
    'ledger_lines_not_in_chart', (select count(*) from erp_smartlife_journal_lines l
                                   where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
                                     and not exists (select 1 from acc_chart_of_accounts c where c.account_code = coalesce(l.account_number, ''))),
    'checked_at', now())
  into v;
  -- Failures make the check fail; warnings are reported beside them (open accounting decisions, not structural defects).
  select coalesce(jsonb_agg(k order by k), '[]'::jsonb) into v_failures
    from unnest(array['duplicate_numbers', 'duplicate_source_numbers', 'orphans', 'self_parent', 'in_cycles', 'source_missing_in_chart',
                      'parent_mismatches', 'ledger_lines_not_in_chart', 'source_parent_not_in_source']) k
   where (v->>k)::bigint > 0;
  if (v->>'depth_limit_reached')::boolean then v_failures := v_failures || '["depth_limit_reached"]'::jsonb; end if;
  select coalesce(jsonb_agg(k order by k), '[]'::jsonb) into v_warnings
    from unnest(array['without_type']) k where (v->>k)::bigint > 0;
  if not v_meta then v_warnings := v_warnings || '["source_metadata_unavailable"]'::jsonb; end if;
  return v || jsonb_build_object('failures', v_failures, 'warnings', v_warnings, 'ok', jsonb_array_length(v_failures) = 0);
end $$;

-- ------------------------------------------------------------------ chart maintenance
-- What uses an account: anything here means its number, type and parent carry history.
create or replace function acc_ledger_account_usage(p_id uuid) returns jsonb language sql stable as $$
  with recursive below as (
    select c.id, c.account_code from acc_chart_of_accounts c where c.id = p_id
    union
    select k.id, k.account_code from acc_chart_of_accounts k join below b on k.parent_id = b.id)
  select jsonb_build_object(
    'native_lines', (select count(*) from acc_journal_lines l where l.account_id = c.id),
    'imported_lines', (select count(*) from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.account_number = c.account_code),
    'voucher_lines', (select count(*) from acc_voucher_lines v where v.account_id = c.id),
    -- history anywhere in the subtree (the account and every account below it): retyping or moving the account moves it
    'subtree_lines', (select count(*) from acc_journal_lines l where l.account_id in (select id from below))
                   + (select count(*) from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
                        and l.account_number in (select account_code from below))
                   + (select count(*) from acc_voucher_lines v where v.account_id in (select id from below)),
    'children', (select count(*) from acc_chart_of_accounts k where k.parent_id = c.id),
    'active_children', (select count(*) from acc_chart_of_accounts k where k.parent_id = c.id and k.is_active),
    'posting_keys', (select coalesce(jsonb_agg(p.key order by p.key), '[]'::jsonb) from acc_posting_accounts p where p.account_id = c.id),
    'money_accounts', (select count(*) from acc_money_accounts m where m.account_id = c.id),
    'recurring_templates', (select count(*) from acc_recurring_journals r where r.status <> 'ended'
                             and exists (select 1 from jsonb_array_elements(r.lines) x where x->>'account_id' = c.id::text)),
    'imported', c.source_system is not null)
  from acc_chart_of_accounts c where c.id = p_id
$$;

-- The next free number below a parent: one above the highest numeric child, same length; without children, the
-- parent's number followed by the child width its level uses elsewhere in the chart (else 2 digits), starting at 1.
create or replace function acc_ledger_next_account_number(p_parent uuid) returns text language plpgsql stable as $$
declare v_parent acc_chart_of_accounts%rowtype; v_max text; v_width integer; v_code text; v_next text; v_i integer := 0;
begin
  if p_parent is null then
    select max(account_code::numeric)::text into v_max from acc_chart_of_accounts where parent_id is null and account_code ~ '^[0-9]+$';
    v_code := coalesce((v_max::numeric + 1)::text, '1');
  else
    select * into v_parent from acc_chart_of_accounts where id = p_parent;
    if not found then raise exception 'ACC:PARENT_NOT_FOUND'; end if;
    select max(account_code) into v_max from acc_chart_of_accounts
     where parent_id = p_parent and account_code ~ '^[0-9]+$' and length(account_code) = (
       select max(length(account_code)) from acc_chart_of_accounts where parent_id = p_parent and account_code ~ '^[0-9]+$');
    if v_max is not null then
      v_code := (v_max::numeric + 1)::text;
      -- One above the highest child keeps its width (999 + 1 is not a three-digit number): never cut it.
      if length(v_code) > length(v_max) then raise exception 'ACC:NO_FREE_NUMBER'; end if;
      v_code := lpad(v_code, length(v_max), '0');
    else
      select mode() within group (order by length(k.account_code) - length(p.account_code)) into v_width
        from acc_chart_of_accounts k join acc_chart_of_accounts p on p.id = k.parent_id
       where length(p.account_code) = length(v_parent.account_code) and k.account_code like p.account_code || '%'
         and length(k.account_code) > length(p.account_code);
      v_code := v_parent.account_code || lpad('1', greatest(coalesce(v_width, 2), 1), '0');
    end if;
  end if;
  -- Never an occupied number: step on within the same width, or say that there is none.
  while exists (select 1 from acc_chart_of_accounts where account_code = v_code) loop
    v_i := v_i + 1;
    if v_i > 1000 or v_code !~ '^[0-9]+$' then raise exception 'ACC:NO_FREE_NUMBER'; end if;
    v_next := (v_code::numeric + 1)::text;
    if length(v_next) > length(v_code) then raise exception 'ACC:NO_FREE_NUMBER'; end if;
    v_code := lpad(v_next, length(v_code), '0');
  end loop;
  return v_code;
end $$;

-- Create (no id) or change (id + expected_updated_at) one account.
-- p_payload: { id?, expected_updated_at?, account_code, name, name_ar?, account_type?, parent_id?, branch_id?, currency?,
--              is_active?, is_postable?, description?, reason?, admin_correction?, map_history? }
-- map_history (or admin_correction) with a reason: the number already carries imported lines and the administrator
-- gives that history to this account (audited as historical_mapping).
-- Refused: a number in use; a parent that is the account itself or below it; an inactive parent; any change of type
-- (also from none to a type) or of parent of an account whose subtree carries history (lines or vouchers of the
-- account or of any account below it, mappings, imported) unless admin_correction is true with a reason (the API
-- allows that to administrators only); a number change of an imported or used account, ever (imported lines are linked
-- by number); a change of is_active (only acc_ledger_set_account_active changes it, with a reason). Every change is
-- written to acc_ledger_audit with actor and reason. The chart lock is taken before anything is read.
create or replace function acc_ledger_save_account(p_payload jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_old acc_chart_of_accounts%rowtype; v_new acc_chart_of_accounts%rowtype; v_parent acc_chart_of_accounts%rowtype;
        v_id uuid; v_code text; v_name text; v_name_ar text; v_type text; v_parent_id uuid; v_branch text; v_currency text;
        v_active boolean; v_postable boolean; v_desc text; v_reason text; v_correction boolean; v_usage jsonb; v_used boolean;
        v_structural text[] := '{}'; v_edits text[]; v_key text; v_history boolean; v_maps_history boolean := false;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_chart_import'));
  v_id := nullif(p_payload->>'id', '')::uuid;
  v_reason := nullif(btrim(p_payload->>'reason'), '');
  v_correction := coalesce((p_payload->>'admin_correction')::boolean, false);
  if v_reason is not null and length(v_reason) > 500 then raise exception 'ACC:REASON_TOO_LONG'; end if;
  if v_id is not null then
    select * into v_old from acc_chart_of_accounts where id = v_id for update;
    if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
    if nullif(p_payload->>'expected_updated_at', '') is not null and (p_payload->>'expected_updated_at')::timestamptz <> v_old.updated_at then
      raise exception 'ACC:STALE_VERSION';
    end if;
  end if;
  v_code := case when p_payload ? 'account_code' then nullif(btrim(p_payload->>'account_code'), '') else v_old.account_code end;
  v_name := case when p_payload ? 'name' then nullif(btrim(p_payload->>'name'), '') else v_old.name end;
  v_name_ar := case when p_payload ? 'name_ar' then nullif(btrim(p_payload->>'name_ar'), '') else v_old.name_ar end;
  v_type := case when p_payload ? 'account_type' then nullif(btrim(p_payload->>'account_type'), '') else v_old.account_type end;
  v_parent_id := case when p_payload ? 'parent_id' then nullif(p_payload->>'parent_id', '')::uuid else v_old.parent_id end;
  v_branch := case when p_payload ? 'branch_id' then nullif(btrim(p_payload->>'branch_id'), '') else v_old.branch_id end;
  v_currency := upper(coalesce(case when p_payload ? 'currency' then nullif(btrim(p_payload->>'currency'), '') else v_old.currency end, 'SAR'));
  v_active := coalesce(case when p_payload ? 'is_active' then (p_payload->>'is_active')::boolean else v_old.is_active end, true);
  v_postable := coalesce(case when p_payload ? 'is_postable' then (p_payload->>'is_postable')::boolean else v_old.is_postable end, true);
  v_desc := case when p_payload ? 'description' then nullif(btrim(p_payload->>'description'), '') else v_old.description end;

  if v_code is null or length(v_code) > 40 or v_code !~ '^[0-9A-Za-z][0-9A-Za-z.-]*$' then raise exception 'ACC:ACCOUNT_CODE_INVALID'; end if;
  if v_name is null then raise exception 'ACC:ACCOUNT_NAME_REQUIRED'; end if;
  if length(v_name) > 200 or length(coalesce(v_name_ar, '')) > 200 then raise exception 'ACC:ACCOUNT_NAME_TOO_LONG'; end if;
  if length(coalesce(v_desc, '')) > 1000 then raise exception 'ACC:DESCRIPTION_TOO_LONG'; end if;
  if v_type is not null and v_type not in ('Asset', 'Liability', 'Equity', 'Revenue', 'Expense') then raise exception 'ACC:INVALID_ACCOUNT_TYPE'; end if;
  if v_currency !~ '^[A-Z]{3}$' then raise exception 'ACC:INVALID_CURRENCY'; end if;
  if v_branch is not null and length(v_branch) > 20 then raise exception 'ACC:INVALID_BRANCH'; end if;
  if exists (select 1 from acc_chart_of_accounts where account_code = v_code and id is distinct from v_id) then raise exception 'ACC:ACCOUNT_CODE_EXISTS'; end if;
  -- A number that already carries imported lines gives that history to this account (its type, parent and totals):
  -- on a new account or a renumbering it is an audited administrator mapping with a reason, never an ordinary edit.
  v_maps_history := v_code is distinct from v_old.account_code
    and exists (select 1 from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.account_number = v_code);
  if v_maps_history then
    if not (v_correction or coalesce((p_payload->>'map_history')::boolean, false)) then raise exception 'ACC:ACCOUNT_NUMBER_HAS_HISTORY'; end if;
    if v_reason is null or length(v_reason) < 5 then raise exception 'ACC:REASON_REQUIRED'; end if;
  end if;

  if v_parent_id is not null then
    select * into v_parent from acc_chart_of_accounts where id = v_parent_id;
    if not found then raise exception 'ACC:PARENT_NOT_FOUND'; end if;
    if v_parent_id = v_id then raise exception 'ACC:PARENT_CYCLE'; end if;
    if v_id is not null and exists (
         with recursive below as (select id from acc_chart_of_accounts where parent_id = v_id
                                  union select c.id from acc_chart_of_accounts c join below b on c.parent_id = b.id)
         select 1 from below where id = v_parent_id) then
      raise exception 'ACC:PARENT_CYCLE';
    end if;
    if not v_parent.is_active and (v_id is null or v_parent_id is distinct from v_old.parent_id or v_active) then raise exception 'ACC:PARENT_INACTIVE'; end if;
  end if;
  if v_id is null then v_type := coalesce(v_type, v_parent.account_type); end if;
  if v_id is not null and v_active is distinct from v_old.is_active then raise exception 'ACC:USE_ACTIVE_ACTION'; end if;

  if v_id is null then
    insert into acc_chart_of_accounts (account_code, name, name_ar, account_type, parent_id, branch_id, currency, is_active, is_postable, description, local_edits)
    values (v_code, v_name, v_name_ar, v_type, v_parent_id, v_branch, v_currency, v_active, v_postable, v_desc,
            (case when v_type is null then '{}'::text[] else array['account_type'] end) || (case when v_parent_id is null then '{}'::text[] else array['parent_id'] end))
    returning * into v_new;
    insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
    values ('account', case when v_maps_history then 'historical_mapping' else 'create' end, v_new.id::text, p_actor, v_reason,
            jsonb_build_object('after', to_jsonb(v_new) - 'local_edits', 'parent_code', v_parent.account_code, 'maps_imported_history', v_maps_history));
    return jsonb_build_object('account', to_jsonb(v_new), 'usage', acc_ledger_account_usage(v_new.id));
  end if;

  v_usage := acc_ledger_account_usage(v_id);
  v_used := (v_usage->>'native_lines')::int > 0 or (v_usage->>'imported_lines')::int > 0 or (v_usage->>'voucher_lines')::int > 0
            or jsonb_array_length(v_usage->'posting_keys') > 0 or (v_usage->>'money_accounts')::int > 0 or (v_usage->>'imported')::boolean;
  v_history := v_used or (v_usage->>'subtree_lines')::bigint > 0;
  if v_code is distinct from v_old.account_code then
    if v_used or (v_usage->>'children')::int > 0 then raise exception 'ACC:ACCOUNT_CODE_LOCKED'; end if;
    v_structural := v_structural || 'account_code'::text;
  end if;
  if v_type is distinct from v_old.account_type then v_structural := v_structural || 'account_type'::text; end if;
  if v_parent_id is distinct from v_old.parent_id then v_structural := v_structural || 'parent_id'::text; end if;
  if v_history and cardinality(array_remove(v_structural, 'account_code')) > 0 then
    if not v_correction then raise exception 'ACC:ACCOUNT_IN_USE'; end if;
    if v_reason is null or length(v_reason) < 5 then raise exception 'ACC:REASON_REQUIRED'; end if;
  end if;
  -- The rules acc_update_account (v18) keeps for mapped and used accounts.
  for v_key in select key from acc_posting_accounts where account_id = v_id order by key loop
    if not v_active or not v_postable then raise exception 'ACC:ACCOUNT_IS_MAPPED:%', v_key; end if;
    if not acc_posting_type_ok(v_key, v_type) then raise exception 'ACC:ACCOUNT_TYPE_NOT_PLAUSIBLE:%', v_key; end if;
  end loop;
  if v_old.is_postable and not v_postable and (v_usage->>'native_lines')::int > 0 then raise exception 'ACC:ACCOUNT_HAS_ENTRIES'; end if;
  if v_old.is_active and not v_active then
    if (v_usage->>'active_children')::int > 0 then raise exception 'ACC:HAS_ACTIVE_CHILDREN'; end if;
    if exists (select 1 from acc_money_accounts m where m.account_id = v_id and m.is_active) then raise exception 'ACC:ACCOUNT_IS_MONEY_ACCOUNT'; end if;
  end if;

  v_edits := v_old.local_edits;
  if (v_name is distinct from v_old.name or v_name_ar is distinct from v_old.name_ar) and not ('name' = any (v_edits)) then v_edits := v_edits || 'name'::text; end if;
  if v_type is distinct from v_old.account_type and not ('account_type' = any (v_edits)) then v_edits := v_edits || 'account_type'::text; end if;
  if v_postable is distinct from v_old.is_postable and not ('is_postable' = any (v_edits)) then v_edits := v_edits || 'is_postable'::text; end if;
  if v_active is distinct from v_old.is_active and not ('is_active' = any (v_edits)) then v_edits := v_edits || 'is_active'::text; end if;
  if v_parent_id is distinct from v_old.parent_id and not ('parent_id' = any (v_edits)) then v_edits := v_edits || 'parent_id'::text; end if;

  update acc_chart_of_accounts
     set account_code = v_code, name = v_name, name_ar = v_name_ar, account_type = v_type, parent_id = v_parent_id, branch_id = v_branch,
         currency = v_currency, is_active = v_active, is_postable = v_postable, description = v_desc, local_edits = v_edits, updated_at = now()
   where id = v_id returning * into v_new;
  insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
  values ('account', case when v_maps_history then 'historical_mapping'
                          when cardinality(array_remove(v_structural, 'account_code')) > 0 and v_history then 'admin_correction' else 'update' end, v_id::text, p_actor, v_reason,
          jsonb_build_object('account_code', v_old.account_code, 'structural', to_jsonb(v_structural),
                             'before', to_jsonb(v_old) - 'local_edits', 'after', to_jsonb(v_new) - 'local_edits'));
  return jsonb_build_object('account', to_jsonb(v_new), 'usage', acc_ledger_account_usage(v_id));
end $$;

create or replace function acc_ledger_set_account_active(p_id uuid, p_active boolean, p_reason text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_chart_of_accounts%rowtype; v_parent_active boolean;
begin
  if p_active is null then raise exception 'ACC:INVALID_PATCH'; end if;
  if nullif(btrim(p_reason), '') is null or length(btrim(p_reason)) < 5 then raise exception 'ACC:REASON_REQUIRED'; end if;
  if length(btrim(p_reason)) > 500 then raise exception 'ACC:REASON_TOO_LONG'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_chart_import'));   -- the lock of every chart change: no child is added meanwhile
  select * into v from acc_chart_of_accounts where id = p_id for update;
  if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  if v.is_active = p_active then return jsonb_build_object('account', to_jsonb(v), 'changed', false); end if;
  if p_active then
    select is_active into v_parent_active from acc_chart_of_accounts where id = v.parent_id;
    if v.parent_id is not null and not coalesce(v_parent_active, false) then raise exception 'ACC:PARENT_INACTIVE'; end if;
  else
    if exists (select 1 from acc_posting_accounts where account_id = p_id) then
      raise exception 'ACC:ACCOUNT_IS_MAPPED:%', (select key from acc_posting_accounts where account_id = p_id order by key limit 1);
    end if;
    if exists (select 1 from acc_chart_of_accounts where parent_id = p_id and is_active) then raise exception 'ACC:HAS_ACTIVE_CHILDREN'; end if;
    if exists (select 1 from acc_money_accounts where account_id = p_id and is_active) then raise exception 'ACC:ACCOUNT_IS_MONEY_ACCOUNT'; end if;
  end if;
  update acc_chart_of_accounts
     set is_active = p_active, updated_at = now(),
         local_edits = case when 'is_active' = any (local_edits) then local_edits else local_edits || 'is_active'::text end
   where id = p_id returning * into v;
  insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
  values ('account', case when p_active then 'restore' else 'deactivate' end, p_id::text, p_actor, btrim(p_reason), jsonb_build_object('account_code', v.account_code));
  return jsonb_build_object('account', to_jsonb(v), 'changed', true);
end $$;

-- Only an account nothing refers to, created here (never an imported one).
create or replace function acc_ledger_delete_account(p_id uuid, p_reason text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_chart_of_accounts%rowtype; v_usage jsonb;
begin
  if nullif(btrim(p_reason), '') is null or length(btrim(p_reason)) < 5 then raise exception 'ACC:REASON_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_chart_import'));
  select * into v from acc_chart_of_accounts where id = p_id for update;
  if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  v_usage := acc_ledger_account_usage(p_id);
  if (v_usage->>'imported')::boolean then raise exception 'ACC:ACCOUNT_IMPORTED'; end if;
  if (v_usage->>'native_lines')::int > 0 or (v_usage->>'imported_lines')::int > 0 or (v_usage->>'voucher_lines')::int > 0
     or (v_usage->>'children')::int > 0 or jsonb_array_length(v_usage->'posting_keys') > 0 or (v_usage->>'money_accounts')::int > 0
     or (v_usage->>'recurring_templates')::int > 0
     or exists (select 1 from acc_opening_balances where rounding_account_id = p_id)
     or exists (select 1 from acc_settings s where to_jsonb(s)->>'opening_rounding_account_id' = p_id::text) then
    raise exception 'ACC:ACCOUNT_IN_USE';
  end if;
  delete from acc_chart_of_accounts where id = p_id;
  insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
  values ('account', 'delete', p_id::text, p_actor, btrim(p_reason), jsonb_build_object('before', to_jsonb(v)));
  return jsonb_build_object('deleted', true, 'id', p_id);
end $$;

-- ------------------------------------------------------------------ account statement
-- One account (or a heading with every account below it): the balance before p_from, every line from p_from to p_to
-- in date order with a running balance, and the closing balance. A year-opening entry of SmartLife inside the range is
-- one row that RESETS the running balance to what it states (reset = true); one dated p_from is the opening itself.
create or replace function acc_ledger_account_statement(p_account_code text, p_from date, p_to date, p_branch text default null,
                                                        p_include_children boolean default null) returns jsonb language plpgsql stable as $$
declare v_acc acc_chart_of_accounts%rowtype; v_codes text[]; v_children boolean; v_branch text := nullif(btrim(p_branch), '');
        v_rows jsonb; v_cut date := acc_ledger_cutover(); v_name text; v_open_at_from boolean; v_imp_open numeric; v_nat_open numeric;
begin
  if nullif(btrim(coalesce(p_account_code, '')), '') is null then raise exception 'ACC:ACCOUNT_REQUIRED'; end if;
  if p_from is null or p_to is null or p_from > p_to or p_from < date '1900-01-01' or p_to > date '2200-12-31' then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select * into v_acc from acc_chart_of_accounts where account_code = btrim(p_account_code);
  if found then
    v_children := coalesce(p_include_children, not v_acc.is_postable);
    if v_children then
      with recursive below as (select id, account_code from acc_chart_of_accounts where id = v_acc.id
                               union select c.id, c.account_code from acc_chart_of_accounts c join below b on c.parent_id = b.id)
      select array_agg(account_code) into v_codes from below;
    else
      v_codes := array[v_acc.account_code];
    end if;
  else
    select max(l.account_name) into v_name from erp_smartlife_journal_lines l
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.account_number = btrim(p_account_code);
    if v_name is null and not exists (select 1 from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
                                       and l.account_number = btrim(p_account_code)) then
      raise exception 'ACC:ACCOUNT_NOT_FOUND';
    end if;
    v_codes := array[btrim(p_account_code)]; v_children := false;
  end if;

  -- The balance has two parts. The native part is every native line that is not an opening, never restarted. The
  -- restated part restarts at each opening: a year opening of the old system, or the native opening entry in force at
  -- the cutover (which restates the imported balances, so the imported history and that opening are never added
  -- together). Every opening entry dated on one day counts as ONE opening (the rule of acc_ledger_balance_of).
  v_nat_open := coalesce((select sum(l.debit - l.credit) from acc_ledger_eligible_lines(v_branch) l
                           where l.src = 'native' and not l.is_year_opening and l.account_code = any (v_codes) and l.entry_date < p_from), 0);
  v_open_at_from := acc_ledger_reset_date(p_from, v_branch) = p_from;
  if v_open_at_from then
    v_imp_open := coalesce((select sum(l.debit - l.credit) from acc_ledger_eligible_lines(v_branch) l
                             where l.is_year_opening and l.entry_date = p_from and l.account_code = any (v_codes)), 0);
  else
    v_imp_open := acc_ledger_balance_of(v_codes, p_from - 1, v_branch) - v_nat_open;
  end if;

  with lines as (
    select l.* from acc_ledger_eligible_lines(v_branch) l
     where l.account_code = any (v_codes) and l.entry_date between p_from and p_to and not l.is_year_opening),
  opening_days as (
    select 'imported'::text as src, e.entry_date, string_agg(e.entry_id, ',' order by e.entry_id) as entry_keys,
           string_agg(coalesce(e.entry_number, e.entry_id), ', ' order by e.entry_id) as entry_nos,
           min(e.entry_datetime) as entry_time, string_agg(distinct e.description, '; ') as description, min(e.entry_id) as first_key,
           'open_dailymove'::text as kind
      from erp_smartlife_journal_entries e
     where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.entry_type = 'open_dailymove'
       and e.posting_status is distinct from 'unposted' and e.entry_date > p_from and e.entry_date <= p_to
       and e.entry_date < coalesce(v_cut, 'infinity'::date)
     group by e.entry_date
    union all
    select 'native', je.entry_date, je.id::text, je.journal_number, coalesce(je.posted_at, je.created_at), je.description, je.id::text, 'opening_balance'
      from acc_ledger_active_opening() o join acc_journal_entries je on je.id = o.entry_id
     where v_branch is null and o.entry_date > p_from and o.entry_date <= p_to),
  resets as (
    select o.src, o.first_key as entry_key, o.entry_date, o.entry_time, o.entry_nos as entry_no,
           o.kind as entry_kind, null::text as reference, o.description as entry_description, o.entry_keys as source_ref,
           null::text as account_code, null::text as account_name, 'Opening (restates the balance)'::text as line_description,
           coalesce((select sum(l.debit) from acc_ledger_eligible_lines(v_branch) l
                      where l.is_year_opening and l.entry_date = o.entry_date and l.account_code = any (v_codes)), 0) as debit,
           coalesce((select sum(l.credit) from acc_ledger_eligible_lines(v_branch) l
                      where l.is_year_opening and l.entry_date = o.entry_date and l.account_code = any (v_codes)), 0) as credit,
           null::text as cost_center_number, null::text as cost_center_name, null::text as branch_id, null::text as branch_name,
           null::text as created_by, -1::numeric as entry_order, 0::numeric as line_seq, o.entry_keys as line_key, true as reset
      from opening_days o),
  allrows as (
    select src, entry_key, entry_date, entry_time, entry_no, entry_kind, reference, entry_description, source_ref, account_code, account_name,
           line_description, debit, credit, cost_center_number, cost_center_name, branch_id, branch_name, created_by, entry_order, line_seq, line_key, false as reset
      from lines
    union all select * from resets),
  ordered as (
    select a.*, row_number() over w as seq, sum(case when a.reset then 1 else 0 end) over w as grp,
           case when a.reset or a.src = 'imported' then a.debit - a.credit else 0 end as imp_amt,
           case when a.src = 'native' and not a.reset then a.debit - a.credit else 0 end as nat_amt
      from allrows a
    window w as (order by a.entry_date, a.reset desc, a.src, a.entry_order, a.entry_key, a.line_seq, a.line_key rows between unbounded preceding and current row)),
  balanced as (
    select o.*,
           (case when o.grp = 0 then v_imp_open else 0 end)
             + sum(o.imp_amt) over (partition by o.grp order by o.seq rows between unbounded preceding and current row) as imp_balance,
           v_nat_open + sum(o.nat_amt) over (order by o.seq rows between unbounded preceding and current row) as nat_balance
      from ordered o)
  select coalesce(jsonb_agg(jsonb_build_object(
           'seq', b.seq, 'src', b.src, 'entry_key', b.entry_key, 'entry_date', b.entry_date, 'entry_time', b.entry_time, 'entry_no', b.entry_no,
           'entry_kind', b.entry_kind, 'reference', b.reference, 'source_ref', b.source_ref,
           'description', coalesce(nullif(b.line_description, ''), b.entry_description), 'notes', case when nullif(b.line_description, '') is not null then b.entry_description end,
           'account_code', b.account_code, 'account_name', b.account_name,
           'cost_center_number', b.cost_center_number, 'cost_center_name', b.cost_center_name, 'branch_id', b.branch_id, 'branch_name', b.branch_name,
           'created_by', b.created_by, 'debit', b.debit, 'credit', b.credit, 'balance', b.imp_balance + b.nat_balance,
           'imported_balance', b.imp_balance, 'native_balance', b.nat_balance, 'reset', b.reset) order by b.seq), '[]'::jsonb)
    into v_rows from balanced b;

  return jsonb_build_object(
    'account', case when v_acc.id is not null then jsonb_build_object('id', v_acc.id, 'account_code', v_acc.account_code, 'name', v_acc.name, 'name_ar', v_acc.name_ar,
                    'account_type', v_acc.account_type, 'is_postable', v_acc.is_postable, 'is_active', v_acc.is_active, 'currency', v_acc.currency, 'in_chart', true)
                    else jsonb_build_object('account_code', btrim(p_account_code), 'name', v_name, 'in_chart', false) end,
    'codes', to_jsonb(v_codes), 'include_children', v_children, 'date_from', p_from, 'date_to', p_to, 'branch', v_branch,
    'native_excluded_by_branch', v_branch is not null, 'cutover_date', v_cut,
    'opening', v_imp_open + v_nat_open, 'opening_imported', v_imp_open, 'opening_native', v_nat_open, 'opening_from_year_entry', v_open_at_from,
    'rows', v_rows,
    'closing', coalesce((select (r->>'balance')::numeric from jsonb_array_elements(v_rows) r order by (r->>'seq')::int desc limit 1), v_imp_open + v_nat_open),
    -- the same figure from the balance rule, as a check the screen shows and the tests compare
    'balance_at_end', acc_ledger_balance_of(v_codes, p_to, v_branch));
end $$;

-- The approval of a journal voucher and whether it still belongs to it. A draft's version moves on with every edit;
-- posting adds one and a reversal one more (v25), so the draft version that was posted is version - 1 (Posted) or
-- version - 2 (Reversed). An approval is valid only for exactly that draft version; otherwise it is returned as stale.
create or replace function acc_ledger_journal_approval(p_voucher uuid) returns jsonb language sql stable as $$
  select case when a.voucher_id is null then null else jsonb_build_object(
           'approved_version', a.approved_version, 'draft_version', x.dv, 'valid', a.approved_version = x.dv,
           'approved_by', a.approved_by, 'approved_by_email', u.email, 'approved_at', a.approved_at, 'note', a.note) end
    from acc_vouchers v
    cross join lateral (select case v.status when 'Draft' then v.version when 'Posted' then v.version - 1 when 'Reversed' then v.version - 2 end as dv) x
    left join acc_journal_approvals a on a.voucher_id = v.id
    left join platform_users u on u.id = a.approved_by
   where v.id = p_voucher and v.kind = 'journal'
$$;

-- ------------------------------------------------------------------ one journal entry in full
-- p_src: 'native' (acc_journal_entries id) or 'imported' (SmartLife entry id). An unposted SmartLife entry is shown too,
-- marked so. Links: the voucher behind a native entry (with its approval and attachments) and the document (v23).
create or replace function acc_ledger_entry(p_src text, p_key text) returns jsonb language plpgsql stable as $$
declare v_e acc_journal_entries%rowtype; v_id uuid; v_head jsonb; v_lines jsonb; v_doc jsonb; v_voucher jsonb; v_s record; v_v acc_vouchers%rowtype;
begin
  if p_src = 'native' then
    begin v_id := p_key::uuid; exception when others then raise exception 'ACC:ENTRY_NOT_FOUND'; end;
    select * into v_e from acc_journal_entries where id = v_id;
    if not found then raise exception 'ACC:ENTRY_NOT_FOUND'; end if;
    v_head := jsonb_build_object('src', 'native', 'entry_key', v_e.id, 'entry_no', v_e.journal_number, 'entry_date', v_e.entry_date,
      'entry_time', coalesce(v_e.posted_at, v_e.created_at), 'entry_kind', coalesce(v_e.source_type, 'manual'),
      'status', case when exists (select 1 from acc_journal_entries r where r.reverses_entry_id = v_e.id) then 'Reversed' else v_e.status end,
      'description', v_e.description, 'reference', v_e.reference, 'currency', v_e.currency,
      'total_debit', v_e.total_debit, 'total_credit', v_e.total_credit,
      'reverses_entry_key', v_e.reverses_entry_id,
      'reversed_by_entry_key', (select r.id from acc_journal_entries r where r.reverses_entry_id = v_e.id order by r.created_at limit 1),
      'created_by', (select u.email from platform_users u where u.id = v_e.created_by), 'posted_at', v_e.posted_at,
      'created_at', v_e.created_at, 'updated_at', v_e.updated_at, 'read_only', false,
      -- an opening that is not in force (reversed) and its reversal cancel each other: listed, never counted
      'counted', not (coalesce(v_e.source_type, '') in ('opening_balance', 'opening_balance_reversal')
                      and v_e.id is distinct from (select o.entry_id from acc_ledger_active_opening() o)),
      'not_counted_reason', case when coalesce(v_e.source_type, '') in ('opening_balance', 'opening_balance_reversal')
                                  and v_e.id is distinct from (select o.entry_id from acc_ledger_active_opening() o) then 'reversed_opening' end);
    select coalesce(jsonb_agg(jsonb_build_object('account_id', c.id, 'account_code', c.account_code, 'account_name', c.name, 'account_name_ar', c.name_ar,
             'cost_center_id', l.cost_center_id, 'cost_center_number', cc.code, 'cost_center_name', cc.name, 'description', l.description, 'debit', l.debit, 'credit', l.credit)
             order by (l.debit = 0), c.account_code, l.id), '[]'::jsonb)
      into v_lines from acc_journal_lines l join acc_chart_of_accounts c on c.id = l.account_id left join acc_cost_centers cc on cc.id = l.cost_center_id
     where l.entry_id = v_e.id;
    select * into v_v from acc_vouchers where journal_entry_id = v_e.id or reversal_entry_id = v_e.id limit 1;
    if found then
      v_voucher := jsonb_build_object('id', v_v.id, 'kind', v_v.kind, 'number', v_v.voucher_number, 'status', v_v.status, 'version', v_v.version,
        'notes', v_v.notes, 'is_reversal_entry', v_v.reversal_entry_id = v_e.id,
        'created_by', (select u.email from platform_users u where u.id = v_v.created_by),
        'posted_by', (select u.email from platform_users u where u.id = v_v.posted_by),
        -- The approval belongs to the journal that was posted. On its reversal entry it is shown only as the original's
        -- approval; the reversal's own actor, date and reason come from the voucher's reversal record.
        'approval', case when v_v.reversal_entry_id = v_e.id then null else acc_ledger_journal_approval(v_v.id) end,
        'original_approval', case when v_v.reversal_entry_id = v_e.id then acc_ledger_journal_approval(v_v.id) end,
        'reversed_by', case when v_v.reversal_entry_id = v_e.id then (select u.email from platform_users u where u.id = v_v.reversed_by) end,
        'reversed_at', case when v_v.reversal_entry_id = v_e.id then v_v.reversed_at end,
        'reversal_reason', case when v_v.reversal_entry_id = v_e.id then v_v.reversal_reason end,
        'attachments', (select coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'file_name', a.file_name, 'content_type', a.content_type, 'byte_size', a.byte_size) order by a.created_at), '[]'::jsonb)
                          from acc_attachments a where a.voucher_id = v_v.id and a.deleted_at is null));
    end if;
    v_doc := (acc_report_entry('native', p_key))->'document';
  elsif p_src = 'imported' then
    select e.* into v_s from erp_smartlife_journal_entries e
     where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.entry_id = p_key;
    if not found then raise exception 'ACC:ENTRY_NOT_FOUND'; end if;
    v_head := jsonb_build_object('src', 'imported', 'entry_key', v_s.entry_id, 'entry_no', v_s.entry_number, 'entry_date', v_s.entry_date,
      'entry_time', v_s.entry_datetime, 'entry_kind', coalesce(v_s.entry_type, 'unknown'),
      'status', case when v_s.posting_status = 'unposted' then 'Unposted' else 'Posted' end,
      'description', v_s.description, 'reference', v_s.reference_number, 'currency', 'SAR', 'fiscal_year', v_s.fiscal_year,
      'branch_id', v_s.branch_id, 'branch_name', v_s.branch_name,
      'created_by', v_s.raw_payload->>'created_by', 'modified_by', v_s.raw_payload->>'modified_by', 'approved_by', v_s.raw_payload->>'confirm_by',
      'updated_at', v_s.raw_payload->>'updated_at', 'synced_at', v_s.last_synced_at,
      'source_files', case when jsonb_typeof(v_s.raw_payload->'files') = 'array' then jsonb_array_length(v_s.raw_payload->'files') else null end,
      'read_only', true,
      -- kept by the old system on or after the cutover: shown, never counted; to be entered natively
      'counted', v_s.posting_status is distinct from 'unposted' and v_s.entry_date < coalesce(acc_ledger_cutover(), 'infinity'::date),
      'not_counted_reason', case when v_s.posting_status = 'unposted' then 'unposted'
                                 when v_s.entry_date >= coalesce(acc_ledger_cutover(), 'infinity'::date) then 'imported_after_cutover' end);
    select coalesce(jsonb_agg(jsonb_build_object('account_id', c.id, 'account_code', l.account_number, 'account_name', coalesce(c.name, l.account_name), 'account_name_ar', c.name_ar,
             'source_account_name', l.account_name, 'cost_center_number', nullif(nullif(btrim(l.cost_center_number), ''), '0'), 'cost_center_name', nullif(btrim(l.cost_center_name), ''),
             'cost_center_id', (select cc.id from acc_cost_centers cc where cc.code = nullif(nullif(btrim(l.cost_center_number), ''), '0') and cc.archived_at is null),
             'branch_id', l.branch_id, 'description', l.statement,
             'debit', case when l.side = 'debit' then l.value else 0 end, 'credit', case when l.side = 'credit' then l.value else 0 end)
             order by l.line_index), '[]'::jsonb)
      into v_lines from erp_smartlife_journal_lines l left join acc_chart_of_accounts c on c.account_code = l.account_number
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.entry_id = v_s.entry_id;
    v_head := v_head || jsonb_build_object(
      'total_debit', (select coalesce(sum((x->>'debit')::numeric), 0) from jsonb_array_elements(v_lines) x),
      'total_credit', (select coalesce(sum((x->>'credit')::numeric), 0) from jsonb_array_elements(v_lines) x));
    if v_s.posting_status is distinct from 'unposted' then v_doc := (acc_report_entry('imported', p_key))->'document'; end if;
  else
    raise exception 'ACC:ENTRY_NOT_FOUND';
  end if;
  return jsonb_build_object('entry', v_head, 'lines', v_lines, 'document', v_doc, 'voucher', v_voucher);
end $$;

-- A new DRAFT manual journal with the lines of any entry. Amounts are rounded to the two decimals a voucher holds;
-- the answer says whether that happened (the draft may then need a correction before it balances). Accounts that are
-- not in the chart are refused (ACC:ACCOUNT_NOT_FOUND:<number>).
create or replace function acc_ledger_copy_entry(p_src text, p_key text, p_idempotency_key text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_entry jsonb; v_lines jsonb := '[]'::jsonb; v_source jsonb; v_line jsonb; v_dr numeric; v_cr numeric; v_rounded boolean := false; v_doc jsonb;
        v_i integer := 0; v_cc text;
begin
  if nullif(btrim(p_idempotency_key), '') is null then raise exception 'ACC:IDEMPOTENCY_KEY_REQUIRED'; end if;
  v_entry := acc_ledger_entry(p_src, p_key);
  -- Every entry is copied from its own lines with their single allocation: a native ledger line carries the cost centre
  -- given to it at posting (or, on a reversal, the one of the line it reverses); an imported line the centre of its number.
  v_source := v_entry->'lines';
  for v_line in select value from jsonb_array_elements(v_source) loop
    if nullif(v_line->>'account_id', '') is null then raise exception 'ACC:ACCOUNT_NOT_FOUND:%', v_line->>'account_code'; end if;
    v_dr := round(coalesce((v_line->>'debit')::numeric, 0), 2); v_cr := round(coalesce((v_line->>'credit')::numeric, 0), 2);
    if v_dr <> coalesce((v_line->>'debit')::numeric, 0) or v_cr <> coalesce((v_line->>'credit')::numeric, 0) then v_rounded := true; end if;
    if v_dr = 0 and v_cr = 0 then continue; end if;
    v_cc := nullif(v_line->>'cost_center_id', '');
    if v_dr > 0 and v_cr > 0 then
      v_lines := v_lines || jsonb_build_array(
        jsonb_build_object('account_id', v_line->>'account_id', 'description', v_line->>'description', 'debit', v_dr, 'credit', 0, 'cost_center_id', v_cc),
        jsonb_build_object('account_id', v_line->>'account_id', 'description', v_line->>'description', 'debit', 0, 'credit', v_cr, 'cost_center_id', v_cc));
    else
      v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', v_line->>'account_id', 'description', v_line->>'description',
                                                                 'debit', v_dr, 'credit', v_cr, 'cost_center_id', v_cc));
    end if;
    v_i := v_i + 1;
  end loop;
  if v_i = 0 then raise exception 'ACC:NO_LINES'; end if;
  v_doc := acc_save_voucher(jsonb_build_object('kind', 'journal', 'idempotency_key', 'copy:' || btrim(p_idempotency_key),
             'voucher_date', current_date, 'reference', v_entry->'entry'->>'reference',
             'notes', 'Copy of ' || coalesce(v_entry->'entry'->>'entry_no', p_key) || coalesce(' — ' || nullif(v_entry->'entry'->>'description', ''), ''),
             'lines', v_lines), p_actor);
  insert into acc_ledger_audit (area, action, ref, actor, detail)
  values ('journal', 'copy', v_doc->'voucher'->>'id', p_actor, jsonb_build_object('from_src', p_src, 'from_key', p_key, 'rounded', v_rounded));
  return v_doc || jsonb_build_object('rounded', v_rounded,
    'balanced', (select coalesce(sum((x->>'debit')::numeric), 0) = coalesce(sum((x->>'credit')::numeric), 0) from jsonb_array_elements(v_lines) x));
end $$;

-- Approval of a draft journal voucher at its current version. A later edit makes it stale (the version moves on).
create or replace function acc_ledger_approve_journal(p_voucher uuid, p_expected_version integer, p_note text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_vouchers%rowtype;
begin
  select * into v from acc_vouchers where id = p_voucher for update;
  if not found or v.kind <> 'journal' then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if p_expected_version is null or p_expected_version <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
  if length(coalesce(p_note, '')) > 500 then raise exception 'ACC:REASON_TOO_LONG'; end if;
  insert into acc_journal_approvals (voucher_id, approved_version, approved_by, approved_at, note)
  values (p_voucher, v.version, p_actor, now(), nullif(btrim(p_note), ''))
  on conflict (voucher_id) do update set approved_version = excluded.approved_version, approved_by = excluded.approved_by,
                                         approved_at = excluded.approved_at, note = excluded.note;
  insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
  values ('journal', 'approve', p_voucher::text, p_actor, nullif(btrim(p_note), ''), jsonb_build_object('version', v.version, 'amount', v.amount));
  return jsonb_build_object('voucher_id', p_voucher, 'approved_version', v.version, 'approved', true);
end $$;

-- Correct a posted manual journal: reverse it (v25 rules: reason, date, period lock) and, in the same transaction, open
-- a new draft with its lines for the corrected version.
create or replace function acc_ledger_correct_journal(p_voucher uuid, p_reason text, p_expected_version integer, p_date date,
                                                      p_idempotency_key text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_vouchers%rowtype; v_rev jsonb; v_copy jsonb;
begin
  if nullif(btrim(p_reason), '') is null or length(btrim(p_reason)) < 5 then raise exception 'ACC:REASON_REQUIRED'; end if;
  -- The voucher row is locked before its state is read: a second correction waits, then finds it reversed and stops.
  select * into v from acc_vouchers where id = p_voucher for update;
  if not found or v.kind <> 'journal' then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status <> 'Posted' then raise exception 'ACC:NOT_REVERSIBLE'; end if;
  if p_expected_version is null or p_expected_version <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
  v_rev := acc_reverse_voucher(p_voucher, 'journal', p_reason, p_expected_version, p_actor, coalesce(p_date, current_date));
  -- One corrected draft per posted version, whatever key the caller sends.
  v_copy := acc_ledger_copy_entry('native', v.journal_entry_id::text, 'correct:' || p_voucher::text || ':' || v.version, p_actor);
  insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
  values ('journal', 'correct', p_voucher::text, p_actor, p_reason, jsonb_build_object('new_draft', v_copy->'voucher'->>'id', 'request_key', p_idempotency_key));
  return jsonb_build_object('reversed', v_rev, 'draft', v_copy);
end $$;

-- ------------------------------------------------------------------ recurring journal templates
create or replace function acc_recurring_occurrence(p_start date, p_frequency text, p_interval integer, p_n integer) returns date language sql immutable as $$
  select (p_start + (p_n * coalesce(p_interval, 1)) * case p_frequency
            when 'daily' then interval '1 day' when 'weekly' then interval '7 days' when 'monthly' then interval '1 month'
            when 'quarterly' then interval '3 months' when 'yearly' then interval '1 year' end)::date
$$;

-- Lines of a template: at least two, every account present, active and postable, one side per line, two decimals,
-- total debit = total credit.
create or replace function acc_recurring_assert_lines(p_lines jsonb) returns jsonb language plpgsql stable as $$
declare v_line jsonb; v_dr numeric := 0; v_cr numeric := 0; v_d numeric; v_c numeric; v_acc acc_chart_of_accounts%rowtype; v_out jsonb := '[]'::jsonb;
begin
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) < 2 then raise exception 'ACC:NO_LINES'; end if;
  for v_line in select value from jsonb_array_elements(p_lines) loop
    if jsonb_typeof(v_line) <> 'object' or nullif(v_line->>'account_id', '') is null then raise exception 'ACC:INVALID_VOUCHER_LINE'; end if;
    select * into v_acc from acc_chart_of_accounts where id = (v_line->>'account_id')::uuid;
    if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
    if not v_acc.is_active then raise exception 'ACC:ACCOUNT_INACTIVE'; end if;
    if not v_acc.is_postable then raise exception 'ACC:ACCOUNT_NOT_POSTABLE'; end if;
    v_d := coalesce(nullif(v_line->>'debit', '')::numeric, 0); v_c := coalesce(nullif(v_line->>'credit', '')::numeric, 0);
    if not acc_voucher_amount_ok(v_d, true) or not acc_voucher_amount_ok(v_c, true) or (v_d > 0) = (v_c > 0) then raise exception 'ACC:INVALID_AMOUNT'; end if;
    if nullif(v_line->>'cost_center_id', '') is not null and not exists (select 1 from acc_cost_centers where id = (v_line->>'cost_center_id')::uuid and archived_at is null) then
      raise exception 'ACC:COST_CENTER_NOT_FOUND';
    end if;
    v_dr := v_dr + v_d; v_cr := v_cr + v_c;
    v_out := v_out || jsonb_build_array(jsonb_build_object('account_id', v_acc.id, 'debit', v_d, 'credit', v_c,
               'description', nullif(btrim(v_line->>'description'), ''), 'cost_center_id', nullif(v_line->>'cost_center_id', '')));
  end loop;
  if v_dr <> v_cr then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  return v_out;
end $$;

-- p_payload: { id?, expected_version?, name, description?, reference?, frequency, interval_count?, start_date, end_date?,
--              max_runs?, lines }. Once a draft was generated the schedule (start, frequency, interval) is fixed.
create or replace function acc_recurring_save(p_payload jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_recurring_journals%rowtype; v_id uuid; v_lines jsonb; v_freq text; v_int integer; v_start date; v_end date; v_max integer;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  v_id := nullif(p_payload->>'id', '')::uuid;
  v_lines := acc_recurring_assert_lines(p_payload->'lines');
  v_freq := p_payload->>'frequency';
  if v_freq is null or v_freq not in ('daily', 'weekly', 'monthly', 'quarterly', 'yearly') then raise exception 'ACC:INVALID_FREQUENCY'; end if;
  v_int := coalesce(nullif(p_payload->>'interval_count', '')::integer, 1);
  if v_int < 1 or v_int > 12 then raise exception 'ACC:INVALID_FREQUENCY'; end if;
  v_start := nullif(p_payload->>'start_date', '')::date;
  v_end := nullif(p_payload->>'end_date', '')::date;
  v_max := nullif(p_payload->>'max_runs', '')::integer;
  if v_start is null or (v_end is not null and v_end < v_start) then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  if v_max is not null and (v_max < 1 or v_max > 1000) then raise exception 'ACC:INVALID_PATCH'; end if;
  if nullif(btrim(p_payload->>'name'), '') is null then raise exception 'ACC:NAME_REQUIRED'; end if;
  if v_id is null then
    insert into acc_recurring_journals (name, description, reference, frequency, interval_count, start_date, end_date, max_runs, lines, created_by)
    values (btrim(p_payload->>'name'), nullif(btrim(p_payload->>'description'), ''), nullif(btrim(p_payload->>'reference'), ''),
            v_freq, v_int, v_start, v_end, v_max, v_lines, p_actor)
    returning * into v;
    insert into acc_ledger_audit (area, action, ref, actor, detail) values ('recurring', 'create', v.id::text, p_actor, to_jsonb(v));
  else
    select * into v from acc_recurring_journals where id = v_id for update;
    if not found then raise exception 'ACC:NOT_FOUND'; end if;
    if nullif(p_payload->>'expected_version', '') is null or (p_payload->>'expected_version')::integer <> v.version then raise exception 'ACC:STALE_VERSION'; end if;
    if v.runs_done > 0 and (v_start <> v.start_date or v_freq <> v.frequency or v_int <> v.interval_count) then raise exception 'ACC:RECURRING_SCHEDULE_LOCKED'; end if;
    update acc_recurring_journals
       set name = btrim(p_payload->>'name'), description = nullif(btrim(p_payload->>'description'), ''), reference = nullif(btrim(p_payload->>'reference'), ''),
           frequency = v_freq, interval_count = v_int, start_date = v_start, end_date = v_end, max_runs = v_max, lines = v_lines,
           version = version + 1, updated_at = now(),
           status = case when status = 'ended' and (v_max is null or v_max > runs_done) and (v_end is null or v_end >= acc_recurring_occurrence(v_start, v_freq, v_int, runs_done))
                         then 'paused' else status end
     where id = v_id returning * into v;
    insert into acc_ledger_audit (area, action, ref, actor, detail) values ('recurring', 'update', v.id::text, p_actor, to_jsonb(v));
  end if;
  return jsonb_build_object('template', to_jsonb(v), 'next_run_date', acc_recurring_occurrence(v.start_date, v.frequency, v.interval_count, v.runs_done));
end $$;

create or replace function acc_recurring_set_status(p_id uuid, p_status text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_recurring_journals%rowtype;
begin
  if p_status is null or p_status not in ('active', 'paused') then raise exception 'ACC:INVALID_PATCH'; end if;
  select * into v from acc_recurring_journals where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status = 'ended' then raise exception 'ACC:RECURRING_ENDED'; end if;
  update acc_recurring_journals set status = p_status, version = version + 1, updated_at = now() where id = p_id returning * into v;
  insert into acc_ledger_audit (area, action, ref, actor, detail) values ('recurring', p_status, p_id::text, p_actor, '{}'::jsonb);
  return jsonb_build_object('template', to_jsonb(v));
end $$;

-- Generate the DRAFTS that are due up to p_as_of (at most 24 per call). Each occurrence has its own idempotency key,
-- so a repeated call never makes a second draft for the same occurrence. Nothing is posted.
create or replace function acc_recurring_generate(p_id uuid, p_as_of date, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_recurring_journals%rowtype; v_date date; v_doc jsonb; v_made jsonb := '[]'::jsonb; v_n integer := 0;
begin
  if p_as_of is null then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select * into v from acc_recurring_journals where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v.status <> 'active' then raise exception 'ACC:RECURRING_NOT_ACTIVE'; end if;
  loop
    exit when v_n >= 24;
    exit when v.max_runs is not null and v.runs_done >= v.max_runs;
    v_date := acc_recurring_occurrence(v.start_date, v.frequency, v.interval_count, v.runs_done);
    exit when v.end_date is not null and v_date > v.end_date;
    exit when v_date > p_as_of;
    v_doc := acc_save_voucher(jsonb_build_object('kind', 'journal', 'idempotency_key', 'recurring:' || v.id || ':' || (v.runs_done + 1),
               'voucher_date', v_date, 'reference', v.reference,
               'notes', 'Recurring: ' || v.name || coalesce(' — ' || v.description, ''), 'lines', v.lines), p_actor);
    insert into acc_recurring_journal_runs (template_id, occurrence, run_date, voucher_id, generated_by)
    values (v.id, v.runs_done + 1, v_date, (v_doc->'voucher'->>'id')::uuid, p_actor)
    on conflict (template_id, occurrence) do nothing;
    v_made := v_made || jsonb_build_array(jsonb_build_object('occurrence', v.runs_done + 1, 'date', v_date, 'voucher_id', v_doc->'voucher'->>'id'));
    v.runs_done := v.runs_done + 1; v_n := v_n + 1;
  end loop;
  v_date := acc_recurring_occurrence(v.start_date, v.frequency, v.interval_count, v.runs_done);
  update acc_recurring_journals
     set runs_done = v.runs_done, updated_at = now(), version = case when v_n > 0 then version + 1 else version end,
         status = case when (v.max_runs is not null and v.runs_done >= v.max_runs) or (v.end_date is not null and v_date > v.end_date) then 'ended' else status end
   where id = p_id returning * into v;
  if v_n > 0 then
    insert into acc_ledger_audit (area, action, ref, actor, detail) values ('recurring', 'generate', p_id::text, p_actor, jsonb_build_object('drafts', v_made, 'as_of', p_as_of));
  end if;
  return jsonb_build_object('template', to_jsonb(v), 'generated', v_made, 'next_run_date', case when v.status = 'ended' then null else v_date end,
                            'more_due', v.status = 'active' and v_date <= p_as_of);
end $$;

-- ------------------------------------------------------------------ cost centre of native ledger lines
-- v25 posting writes the ledger lines of a voucher without the cost centre its account lines carry. When a voucher is
-- posted (journal_entry_id set) or reversed (reversal_entry_id set), this copies the centre onto the ledger lines, so
-- every report reads ONE allocation per posted line: the ledger line's own. Pairing is deterministic: voucher account
-- lines and ledger lines are matched on account, debit, credit and description, in order (sort order of the voucher;
-- line id of the ledger). Lines that match the same key carry the same amount on the same account, so which one gets
-- which centre changes no total. A reversal takes the centre of the line it reverses (sides swapped). Only lines
-- whose centre is still empty are written; a line that cannot be paired keeps none and is reported as unassigned.
create or replace function acc_ledger_sync_voucher_cost_centers(p_voucher uuid) returns integer language plpgsql as $$
declare v acc_vouchers%rowtype; v_n integer := 0; v_m integer;
begin
  select * into v from acc_vouchers where id = p_voucher;
  if not found then return 0; end if;
  if v.journal_entry_id is not null then
    with vl as (
      select l.account_id, l.debit, l.credit, coalesce(l.description, '') as d, l.cost_center_id,
             row_number() over (partition by l.account_id, l.debit, l.credit, coalesce(l.description, '') order by l.sort_order, l.id) as k
        from acc_voucher_lines l where l.voucher_id = v.id and l.line_type = 'account'),
    jl as (
      select j.id, j.account_id, j.debit, j.credit, coalesce(j.description, '') as d,
             row_number() over (partition by j.account_id, j.debit, j.credit, coalesce(j.description, '') order by j.id) as k
        from acc_journal_lines j where j.entry_id = v.journal_entry_id)
    update acc_journal_lines t set cost_center_id = vl.cost_center_id
      from jl join vl on vl.account_id = jl.account_id and vl.debit = jl.debit and vl.credit = jl.credit and vl.d = jl.d and vl.k = jl.k
     where t.id = jl.id and t.cost_center_id is null and vl.cost_center_id is not null;
    get diagnostics v_m = row_count; v_n := v_n + v_m;
  end if;
  if v.reversal_entry_id is not null and v.journal_entry_id is not null then
    v_n := v_n + acc_ledger_sync_reversal_cost_centers(v.reversal_entry_id, v.journal_entry_id);
  end if;
  return v_n;
end $$;

-- The reversal of a ledger entry carries the centres of the entry it reverses, line for line with the sides swapped.
create or replace function acc_ledger_sync_reversal_cost_centers(p_reversal uuid, p_original uuid) returns integer language plpgsql as $$
declare v_n integer;
begin
  with o as (
    select j.account_id, j.debit, j.credit, j.cost_center_id,
           row_number() over (partition by j.account_id, j.debit, j.credit order by j.id) as k
      from acc_journal_lines j where j.entry_id = p_original),
  r as (
    select j.id, j.account_id, j.debit, j.credit,
           row_number() over (partition by j.account_id, j.debit, j.credit order by j.id) as k
      from acc_journal_lines j where j.entry_id = p_reversal)
  update acc_journal_lines t set cost_center_id = o.cost_center_id
    from r join o on o.account_id = r.account_id and o.debit = r.credit and o.credit = r.debit and o.k = r.k
   where t.id = r.id and t.cost_center_id is null and o.cost_center_id is not null;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create or replace function acc_ledger_voucher_cost_center_trigger() returns trigger language plpgsql as $$
begin
  perform acc_ledger_sync_voucher_cost_centers(new.id);
  return null;
end $$;

drop trigger if exists acc_vouchers_cost_center_sync on acc_vouchers;
create trigger acc_vouchers_cost_center_sync after update of journal_entry_id, reversal_entry_id on acc_vouchers
  for each row when (old.journal_entry_id is distinct from new.journal_entry_id or old.reversal_entry_id is distinct from new.reversal_entry_id)
  execute function acc_ledger_voucher_cost_center_trigger();

-- Vouchers posted before this file: the same pairing, once (re-runnable: only empty centres are written).
do $$
declare r record;
begin
  for r in select id from acc_vouchers where journal_entry_id is not null loop
    perform acc_ledger_sync_voucher_cost_centers(r.id);
  end loop;
end $$;

-- ------------------------------------------------------------------ cost centres
-- p_payload: { id?, expected_updated_at?, code, name, name_ar?, parent_id?, branch_id?, cc_type?, description?, map_history?, reason? }
create or replace function acc_cost_center_save(p_payload jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_old acc_cost_centers%rowtype; v_new acc_cost_centers%rowtype; v_id uuid; v_code text; v_name text; v_parent uuid; v_type text; v_edits text[];
        v_maps boolean := false;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_cost_centers'));
  v_id := nullif(p_payload->>'id', '')::uuid;
  if v_id is not null then
    select * into v_old from acc_cost_centers where id = v_id for update;
    if not found then raise exception 'ACC:COST_CENTER_NOT_FOUND'; end if;
    if nullif(p_payload->>'expected_updated_at', '') is not null and (p_payload->>'expected_updated_at')::timestamptz <> v_old.updated_at then raise exception 'ACC:STALE_VERSION'; end if;
  end if;
  v_code := case when p_payload ? 'code' then nullif(btrim(p_payload->>'code'), '') else v_old.code end;
  v_name := case when p_payload ? 'name' then nullif(btrim(p_payload->>'name'), '') else v_old.name end;
  v_parent := case when p_payload ? 'parent_id' then nullif(p_payload->>'parent_id', '')::uuid else v_old.parent_id end;
  v_type := coalesce(case when p_payload ? 'cc_type' then nullif(btrim(p_payload->>'cc_type'), '') else v_old.cc_type end, 'other');
  if v_code is null or length(v_code) > 40 or v_code !~ '^[0-9A-Za-z][0-9A-Za-z.-]*$' then raise exception 'ACC:COST_CENTER_CODE_INVALID'; end if;
  if v_name is null or length(v_name) > 200 then raise exception 'ACC:COST_CENTER_NAME_REQUIRED'; end if;
  if v_type not in ('department', 'project', 'warehouse', 'other') then raise exception 'ACC:INVALID_PATCH'; end if;
  if exists (select 1 from acc_cost_centers where code = v_code and id is distinct from v_id) then raise exception 'ACC:COST_CENTER_CODE_EXISTS'; end if;
  -- A code with history never changes: imported, on a ledger line, on a voucher line (draft or posted), on a recurring
  -- template, or carried by imported lines under the current code.
  if v_id is not null and v_code is distinct from v_old.code and (v_old.source_system is not null
       or exists (select 1 from acc_journal_lines where cost_center_id = v_id)
       or exists (select 1 from acc_voucher_lines where cost_center_id = v_id)
       or exists (select 1 from acc_recurring_journals r, jsonb_array_elements(r.lines) x where x->>'cost_center_id' = v_id::text)
       or exists (select 1 from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
                    and nullif(nullif(btrim(l.cost_center_number), ''), '0') = v_old.code)) then
    raise exception 'ACC:COST_CENTER_CODE_LOCKED';
  end if;
  -- A code that imported lines already carry gives that history to this centre: an audited administrator mapping.
  if v_code is distinct from v_old.code and exists (select 1 from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
                                                     and nullif(nullif(btrim(l.cost_center_number), ''), '0') = v_code) then
    if not coalesce((p_payload->>'map_history')::boolean, false) then raise exception 'ACC:COST_CENTER_CODE_HAS_HISTORY'; end if;
    if length(coalesce(nullif(btrim(p_payload->>'reason'), ''), '')) < 5 then raise exception 'ACC:REASON_REQUIRED'; end if;
    v_maps := true;
  end if;
  if v_parent is not null then
    if not exists (select 1 from acc_cost_centers where id = v_parent) then raise exception 'ACC:PARENT_NOT_FOUND'; end if;
    if v_parent = v_id or (v_id is not null and exists (
         with recursive below as (select id from acc_cost_centers where parent_id = v_id union select c.id from acc_cost_centers c join below b on c.parent_id = b.id)
         select 1 from below where id = v_parent)) then raise exception 'ACC:PARENT_CYCLE'; end if;
    if exists (select 1 from acc_cost_centers where id = v_parent and archived_at is not null) then raise exception 'ACC:PARENT_INACTIVE'; end if;
  end if;
  if v_id is null then
    insert into acc_cost_centers (code, name, name_ar, parent_id, branch_id, cc_type, description, is_active, created_by, local_edits)
    values (v_code, v_name, nullif(btrim(p_payload->>'name_ar'), ''), v_parent, nullif(btrim(p_payload->>'branch_id'), ''), v_type,
            nullif(btrim(p_payload->>'description'), ''), true, p_actor, case when v_parent is null then '{}'::text[] else array['parent_id'] end)
    returning * into v_new;
    insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
    values ('cost_center', case when v_maps then 'historical_mapping' else 'create' end, v_new.id::text, p_actor, nullif(btrim(p_payload->>'reason'), ''), to_jsonb(v_new));
  else
    v_edits := v_old.local_edits;
    if (v_name is distinct from v_old.name or (p_payload ? 'name_ar' and nullif(btrim(p_payload->>'name_ar'), '') is distinct from v_old.name_ar)) and not ('name' = any (v_edits)) then v_edits := v_edits || 'name'::text; end if;
    if v_parent is distinct from v_old.parent_id and not ('parent_id' = any (v_edits)) then v_edits := v_edits || 'parent_id'::text; end if;
    update acc_cost_centers
       set code = v_code, name = v_name, name_ar = case when p_payload ? 'name_ar' then nullif(btrim(p_payload->>'name_ar'), '') else name_ar end,
           parent_id = v_parent, branch_id = case when p_payload ? 'branch_id' then nullif(btrim(p_payload->>'branch_id'), '') else branch_id end,
           cc_type = v_type, description = case when p_payload ? 'description' then nullif(btrim(p_payload->>'description'), '') else description end,
           local_edits = v_edits, updated_at = now()
     where id = v_id returning * into v_new;
    insert into acc_ledger_audit (area, action, ref, actor, reason, detail) values ('cost_center', case when v_maps then 'historical_mapping' else 'update' end, v_id::text, p_actor,
      nullif(btrim(p_payload->>'reason'), ''), jsonb_build_object('before', to_jsonb(v_old), 'after', to_jsonb(v_new)));
  end if;
  return jsonb_build_object('cost_center', to_jsonb(v_new));
end $$;

create or replace function acc_cost_center_archive(p_id uuid, p_archive boolean, p_reason text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v acc_cost_centers%rowtype;
begin
  if p_archive is null then raise exception 'ACC:INVALID_PATCH'; end if;
  if nullif(btrim(p_reason), '') is null or length(btrim(p_reason)) < 5 then raise exception 'ACC:REASON_REQUIRED'; end if;
  if length(btrim(p_reason)) > 500 then raise exception 'ACC:REASON_TOO_LONG'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_cost_centers'));   -- the lock of save and import: no child is added meanwhile
  select * into v from acc_cost_centers where id = p_id for update;
  if not found then raise exception 'ACC:COST_CENTER_NOT_FOUND'; end if;
  if p_archive and exists (select 1 from acc_cost_centers where parent_id = p_id and archived_at is null) then raise exception 'ACC:HAS_ACTIVE_CHILDREN'; end if;
  if not p_archive and v.parent_id is not null and exists (select 1 from acc_cost_centers where id = v.parent_id and archived_at is not null) then raise exception 'ACC:PARENT_INACTIVE'; end if;
  update acc_cost_centers
     set archived_at = case when p_archive then coalesce(archived_at, now()) end, archived_by = case when p_archive then p_actor end,
         is_active = not p_archive, updated_at = now()
   where id = p_id returning * into v;
  insert into acc_ledger_audit (area, action, ref, actor, reason, detail)
  values ('cost_center', case when p_archive then 'archive' else 'restore' end, p_id::text, p_actor, btrim(p_reason), jsonb_build_object('code', v.code));
  return jsonb_build_object('cost_center', to_jsonb(v));
end $$;

-- Copy SmartLife's cost centres (the stored list, crm_record_mappings entity 'cost-centers') into the master. Idempotent:
-- new ones are added, existing ones linked or renamed unless renamed here; nothing is deleted. SmartLife states no
-- parent: one is derived from the longest other SmartLife number that is a proper prefix of this one (parent_derived).
create or replace function acc_import_cost_centers_from_source(p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_source integer; v_created integer; v_linked integer; v_renamed integer; v_parents integer := 0; v_skipped integer := 0; v_result jsonb;
        r record; v_cycle boolean;
begin
  perform pg_advisory_xact_lock(hashtext('acc_cost_centers'));
  create temporary table if not exists _acc_cc_src (source_id text primary key, number text, name text) on commit drop;
  truncate _acc_cc_src;
  insert into _acc_cc_src (source_id, number, name)
  select distinct on (coalesce(m.metadata->'raw_payload'->>'id', m.source_record_id))
         coalesce(m.metadata->'raw_payload'->>'id', m.source_record_id), nullif(btrim(m.metadata->'raw_payload'->>'number'), ''),
         nullif(btrim(m.metadata->'raw_payload'->>'name'), '')
    from crm_record_mappings m
   where m.tenant_id = 'alfarooque' and m.entity_type = 'cost-centers' and m.source_system = 'smartlife'
   order by coalesce(m.metadata->'raw_payload'->>'id', m.source_record_id), m.updated_at desc nulls last;
  delete from _acc_cc_src where number is null;
  select count(*) into v_source from _acc_cc_src;
  if v_source = 0 then raise exception 'ACC:SOURCE_COST_CENTERS_EMPTY'; end if;

  update acc_cost_centers c set source_system = 'smartlife', source_id = s.source_id, source_number = s.number, updated_at = now()
    from _acc_cc_src s where c.code = s.number and c.source_system is null;
  get diagnostics v_linked = row_count;
  insert into acc_cost_centers (code, name, name_ar, cc_type, is_active, source_system, source_id, source_number, created_by)
  select s.number, coalesce(s.name, s.number), case when s.name ~ '[؀-ۿ]' then s.name end, 'other', true, 'smartlife', s.source_id, s.number, p_actor
    from _acc_cc_src s
   where not exists (select 1 from acc_cost_centers c where c.code = s.number)
     and not exists (select 1 from acc_cost_centers c where c.source_system = 'smartlife' and c.source_id = s.source_id);
  get diagnostics v_created = row_count;
  update acc_cost_centers c set name = coalesce(s.name, s.number), name_ar = case when s.name ~ '[؀-ۿ]' then s.name else c.name_ar end, updated_at = now()
    from _acc_cc_src s
   where c.source_system = 'smartlife' and c.source_id = s.source_id and not ('name' = any (c.local_edits)) and c.name is distinct from coalesce(s.name, s.number);
  get diagnostics v_renamed = row_count;

  -- Parents, recomputed on every import for every SmartLife centre whose parent was not chosen here: the longest other
  -- SmartLife code that is a proper prefix of its code and is not archived (SmartLife states no parent). A derived
  -- parent that would put the centre below itself (through a parent chosen here) is not applied and is counted.
  for r in
    select ch.id, ch.parent_id,
           (select p.id from acc_cost_centers p where p.source_system = 'smartlife' and p.id <> ch.id and p.archived_at is null
              and length(p.code) < length(ch.code) and left(ch.code, length(p.code)) = p.code
            order by length(p.code) desc limit 1) as proposed
      from acc_cost_centers ch
     where ch.source_system = 'smartlife' and not ('parent_id' = any (ch.local_edits))
     order by length(ch.code), ch.code
  loop
    continue when r.proposed is not distinct from r.parent_id;
    if r.proposed is not null then
      with recursive up as (select id, parent_id from acc_cost_centers where id = r.proposed
                            union select c.id, c.parent_id from acc_cost_centers c join up on c.id = up.parent_id)
      select exists (select 1 from up where id = r.id) into v_cycle;
      if v_cycle then v_skipped := v_skipped + 1; continue; end if;
    end if;
    update acc_cost_centers set parent_id = r.proposed, updated_at = now() where id = r.id;
    v_parents := v_parents + 1;
  end loop;
  v_result := jsonb_build_object('source_cost_centers', v_source, 'created', v_created, 'linked_existing', v_linked, 'renamed', v_renamed,
    'parents_derived', v_parents, 'parents_skipped_cycle', v_skipped, 'cost_centers', (select count(*) from acc_cost_centers),
    'line_numbers_without_master', (select count(distinct l.cost_center_number) from acc_ledger_all_lines l where l.src = 'imported' and l.cost_center_number is not null
                                      and not exists (select 1 from acc_cost_centers c where c.code = l.cost_center_number)));
  insert into acc_ledger_audit (area, action, actor, detail) values ('cost_center', 'import', p_actor, v_result);
  return v_result;
end $$;

-- Every line that carries a cost centre: imported lines and native ledger lines, each with its own single allocation
-- (native lines receive it from their voucher at posting, acc_ledger_sync_voucher_cost_centers). Native lines carry no
-- branch: a branch filter leaves them out, and the answer says so.
create or replace function acc_cost_center_lines(p_branch text default null)
returns table (src text, via text, entry_key text, entry_date date, entry_no text, entry_kind text, reference text, source_ref text,
               entry_description text, line_description text, account_code text, account_name text, debit numeric, credit numeric,
               cost_center_number text, cost_center_name text, branch_id text, branch_name text, entry_order numeric, line_seq numeric, line_key text)
language sql stable as $$
  select l.src, 'ledger'::text, l.entry_key, l.entry_date, l.entry_no, l.entry_kind, l.reference, l.source_ref, l.entry_description, l.line_description,
         l.account_code, l.account_name, l.debit, l.credit, l.cost_center_number, l.cost_center_name, l.branch_id, l.branch_name,
         l.entry_order, l.line_seq, l.line_key
    from acc_ledger_eligible_lines(p_branch) l
   where l.cost_center_number is not null and not l.is_year_opening
$$;

-- Reconciliation of cost-centre allocation with the ledger for a period: revenue and expense lines (the lines a
-- profit or loss is made of), debit and credit apart, split into lines with a cost centre and lines without one.
-- assigned + unassigned = ledger, per source and side; the screens show it beside every cost-centre statement.
create or replace function acc_cost_center_reconciliation(p_from date, p_to date, p_branch text default null) returns jsonb language sql stable as $$
  with pl as (
    select l.src, l.cost_center_number is not null as assigned, l.debit, l.credit
      from acc_ledger_eligible_lines(p_branch) l join acc_chart_of_accounts c on c.account_code = l.account_code
     where c.account_type in ('Expense', 'Revenue') and not l.is_year_opening and l.entry_date between p_from and p_to)
  select coalesce(jsonb_object_agg(src, jsonb_build_object(
           'ledger_debit', ld, 'ledger_credit', lc, 'assigned_debit', ad, 'assigned_credit', ac, 'unassigned_debit', ud, 'unassigned_credit', uc,
           'assigned_lines', an, 'unassigned_lines', un, 'reconciles', ad + ud = ld and ac + uc = lc)), '{}'::jsonb)
    from (select src, sum(debit) ld, sum(credit) lc,
                 coalesce(sum(debit) filter (where assigned), 0) ad, coalesce(sum(credit) filter (where assigned), 0) ac,
                 coalesce(sum(debit) filter (where not assigned), 0) ud, coalesce(sum(credit) filter (where not assigned), 0) uc,
                 count(*) filter (where assigned) an, count(*) filter (where not assigned) un
            from pl group by src) x
$$;

-- Every cost centre (master and numbers seen on lines) with its figures in a period. P/L by account type:
-- Revenue lines count as income (credit - debit), Expense lines as expenses (debit - credit); other and untyped lines
-- are counted apart and never enter the profit or loss.
create or replace function acc_cost_center_list(p_from date, p_to date, p_branch text default null) returns jsonb language plpgsql stable as $$
declare v_rows jsonb;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  with fig as (
    select l.cost_center_number as code, max(l.cost_center_name) as line_name,
           sum(case when c.account_type = 'Expense' then l.debit - l.credit else 0 end) as expenses,
           sum(case when c.account_type = 'Revenue' then l.credit - l.debit else 0 end) as income,
           count(*) filter (where c.account_type is null or c.account_type not in ('Expense', 'Revenue')) as other_lines,
           count(*) filter (where l.via = 'voucher_line') as voucher_lines,
           count(*) as lines
      from acc_cost_center_lines(p_branch) l left join acc_chart_of_accounts c on c.account_code = l.account_code
     where l.entry_date between p_from and p_to
     group by l.cost_center_number)
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', cc.id, 'code', coalesce(cc.code, f.code), 'name', coalesce(cc.name, f.line_name), 'name_ar', cc.name_ar, 'parent_id', cc.parent_id,
           'branch_id', cc.branch_id, 'cc_type', cc.cc_type, 'description', cc.description, 'source_system', cc.source_system,
           'archived', cc.archived_at is not null, 'updated_at', cc.updated_at, 'in_master', cc.id is not null,
           'expenses', coalesce(f.expenses, 0), 'income', coalesce(f.income, 0), 'other_lines', coalesce(f.other_lines, 0),
           'voucher_lines', coalesce(f.voucher_lines, 0), 'lines', coalesce(f.lines, 0))
           order by coalesce(cc.code, f.code) collate "C"), '[]'::jsonb)
    into v_rows
    from acc_cost_centers cc full join fig f on f.code = cc.code;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'branch', nullif(btrim(p_branch), ''), 'native_excluded_by_branch', nullif(btrim(p_branch), '') is not null,
                            'cost_centers', v_rows);
end $$;

create or replace function acc_cost_center_statement(p_code text, p_from date, p_to date, p_branch text default null, p_include_children boolean default true)
returns jsonb language plpgsql stable as $$
declare v_cc acc_cost_centers%rowtype; v_codes text[]; v_rows jsonb; v_tot jsonb; v_unassigned jsonb;
begin
  if nullif(btrim(coalesce(p_code, '')), '') is null then raise exception 'ACC:COST_CENTER_REQUIRED'; end if;
  if p_from is null or p_to is null or p_from > p_to or p_from < date '1900-01-01' or p_to > date '2200-12-31' then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select * into v_cc from acc_cost_centers where code = btrim(p_code);
  if found and coalesce(p_include_children, true) then
    with recursive below as (select id, code from acc_cost_centers where id = v_cc.id
                             union select c.id, c.code from acc_cost_centers c join below b on c.parent_id = b.id)
    select array_agg(code) into v_codes from below;
  else
    v_codes := array[btrim(p_code)];
    if v_cc.id is null and not exists (select 1 from acc_cost_center_lines(null) l where l.cost_center_number = btrim(p_code)) then raise exception 'ACC:COST_CENTER_NOT_FOUND'; end if;
  end if;
  with x as (
    select l.*, c.account_type,
           case when c.account_type = 'Expense' then l.debit - l.credit else 0 end as expense,
           case when c.account_type = 'Revenue' then l.credit - l.debit else 0 end as income,
           case when c.account_type in ('Expense', 'Revenue') then 'pl' when c.account_type is null then 'untyped' else 'other' end as class
      from acc_cost_center_lines(p_branch) l left join acc_chart_of_accounts c on c.account_code = l.account_code
     where l.cost_center_number = any (v_codes) and l.entry_date between p_from and p_to),
  o as (
    select x.*, row_number() over w as seq, sum(x.income - x.expense) over w as running
      from x window w as (order by x.entry_date, x.src, x.entry_order, x.entry_key, x.line_seq, x.line_key rows between unbounded preceding and current row))
  select coalesce(jsonb_agg(jsonb_build_object('seq', o.seq, 'src', o.src, 'via', o.via, 'entry_key', o.entry_key, 'entry_no', o.entry_no, 'entry_date', o.entry_date,
           'entry_kind', o.entry_kind, 'branch_id', o.branch_id, 'branch_name', o.branch_name, 'reference', o.reference, 'source_ref', o.source_ref,
           'description', coalesce(nullif(o.line_description, ''), o.entry_description), 'account_code', o.account_code, 'account_name', o.account_name,
           'account_type', o.account_type, 'class', o.class, 'cost_center_number', o.cost_center_number, 'cost_center_name', o.cost_center_name,
           'debit', o.debit, 'credit', o.credit, 'expense', o.expense, 'income', o.income, 'running', o.running) order by o.seq), '[]'::jsonb),
         jsonb_build_object('expenses', coalesce(sum(o.expense), 0), 'income', coalesce(sum(o.income), 0), 'profit_loss', coalesce(sum(o.income - o.expense), 0),
                            'other_debit', coalesce(sum(o.debit) filter (where o.class <> 'pl'), 0), 'other_credit', coalesce(sum(o.credit) filter (where o.class <> 'pl'), 0),
                            'untyped_lines', count(*) filter (where o.class = 'untyped'), 'voucher_lines', count(*) filter (where o.via = 'voucher_line'),
                            'lines', count(*))
    into v_rows, v_tot from o;
  -- Native P/L lines of the period that carry no cost centre: they belong to no centre, and the statement says how many
  -- and how much instead of leaving them out silently. Same single source as the rows (the ledger line's allocation).
  select jsonb_build_object('lines', count(*), 'debit', coalesce(sum(l.debit), 0), 'credit', coalesce(sum(l.credit), 0))
    into v_unassigned
    from acc_ledger_eligible_lines(p_branch) l join acc_chart_of_accounts c on c.account_code = l.account_code
   where l.src = 'native' and l.cost_center_number is null and not l.is_year_opening and c.account_type in ('Expense', 'Revenue')
     and l.entry_date between p_from and p_to;
  return jsonb_build_object('cost_center', case when v_cc.id is not null then to_jsonb(v_cc) else jsonb_build_object('code', btrim(p_code), 'in_master', false) end,
    'codes', to_jsonb(v_codes), 'date_from', p_from, 'date_to', p_to, 'branch', nullif(btrim(p_branch), ''),
    'native_excluded_by_branch', nullif(btrim(p_branch), '') is not null, 'rows', v_rows, 'totals', v_tot,
    'native_without_cost_center', v_unassigned, 'reconciliation', acc_cost_center_reconciliation(p_from, p_to, p_branch));
end $$;

-- ------------------------------------------------------------------ journal book (every posted entry, both ledgers)
-- One row per posted entry dated in the period, nothing left out, each marked whether balances count it:
--   counted = true   imported entries before the cutover; every native entry except an opening that is not in force;
--   counted = false  a native opening that was reversed, and its reversal (group 'reversed_opening': they cancel each
--                    other and the opening in force restates the balances); an imported entry dated on or after the
--                    cutover (group 'imported_after_cutover': kept by the old system after the cutover, never counted;
--                    to be entered natively).
-- p_src: 'native' | 'imported' | 'not_counted' (only the entries balances do not count). Search in number, reference
-- and description. Paged in the database (p_limit at most 500); the total is the count of every matching entry.
create or replace function acc_ledger_entry_list(p_from date, p_to date, p_search text default null, p_src text default null,
                                                 p_limit integer default 50, p_offset integer default 0) returns jsonb language plpgsql stable as $$
declare v_rows jsonb; v_total bigint; v_groups jsonb; v_q text := nullif(btrim(coalesce(p_search, '')), ''); v_cut date := acc_ledger_cutover();
        v_active uuid := (select o.entry_id from acc_ledger_active_opening() o);
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  if p_src is not null and p_src not in ('native', 'imported', 'not_counted') then raise exception 'ACC:INVALID_PATCH'; end if;
  with e as (
    select l.src, l.entry_key, min(l.entry_date) as entry_date, max(l.entry_time) as entry_time, max(l.entry_no) as entry_no, max(l.entry_kind) as entry_kind,
           max(l.reference) as reference, max(l.entry_description) as description, sum(l.debit) as total_debit, sum(l.credit) as total_credit,
           count(*) as lines, max(l.entry_order) as entry_order, max(l.created_by) as created_by, bool_or(l.is_native_opening) as native_opening
      from public.acc_ledger_all_lines l
     where l.entry_date between p_from and p_to
     group by l.src, l.entry_key),
  g as (
    select e.*,
           case when e.src = 'imported' and e.entry_date >= coalesce(v_cut, 'infinity'::date) then 'imported_after_cutover'
                when e.src = 'native' and e.native_opening and e.entry_key is distinct from v_active::text then 'reversed_opening'
                else 'counted' end as grp
      from e),
  f as (
    select g.*, g.grp = 'counted' as counted from g
     where (p_src is null or (p_src = 'not_counted' and g.grp <> 'counted') or (p_src in ('native', 'imported') and g.src = p_src))
       and (v_q is null or coalesce(g.entry_no, '') ilike '%' || v_q || '%' or coalesce(g.reference, '') ilike '%' || v_q || '%'
            or coalesce(g.description, '') ilike '%' || v_q || '%'))
  select (select count(*) from f),
         (select coalesce(jsonb_object_agg(grp, n), '{}'::jsonb) from (select grp, count(*) n from f group by grp) c),
         coalesce((select jsonb_agg(to_jsonb(x) - 'native_opening' order by x.entry_date desc, x.entry_order desc, x.entry_key desc)
                     from (select * from f order by entry_date desc, entry_order desc, entry_key desc
                            limit greatest(1, least(coalesce(p_limit, 50), 500)) offset greatest(0, coalesce(p_offset, 0))) x), '[]'::jsonb)
    into v_total, v_groups, v_rows;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'total', v_total, 'groups', v_groups, 'rows', v_rows, 'cutover_date', v_cut);
end $$;

-- ------------------------------------------------------------------ access
-- Server only (service role). Row level security is on for every new table with no policy.
do $$
declare r text; f text; t text;
begin
  foreach t in array array['acc_ledger_audit', 'acc_journal_approvals', 'acc_recurring_journals', 'acc_recurring_journal_runs', 'acc_cost_centers', 'acc_ledger_all_lines'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant select, insert, update, delete on public.acc_ledger_audit, public.acc_journal_approvals, public.acc_recurring_journals,
      public.acc_recurring_journal_runs, public.acc_cost_centers to service_role;
    grant select on public.acc_ledger_all_lines to service_role;
  end if;
  foreach f in array array[
    'acc_ledger_cutover()', 'acc_ledger_eligible_lines(text)', 'acc_ledger_year_opening(date)', 'acc_ledger_balance_of(text[],date,text)',
    'acc_ledger_balances(date,text)', 'acc_ledger_chart(date,text)', 'acc_chart_integrity()', 'acc_ledger_account_usage(uuid)',
    'acc_ledger_next_account_number(uuid)', 'acc_ledger_save_account(jsonb,uuid)', 'acc_ledger_set_account_active(uuid,boolean,text,uuid)',
    'acc_ledger_delete_account(uuid,text,uuid)', 'acc_ledger_account_statement(text,date,date,text,boolean)', 'acc_ledger_entry(text,text)',
    'acc_ledger_copy_entry(text,text,text,uuid)', 'acc_ledger_approve_journal(uuid,integer,text,uuid)',
    'acc_ledger_correct_journal(uuid,text,integer,date,text,uuid)', 'acc_recurring_occurrence(date,text,integer,integer)',
    'acc_recurring_assert_lines(jsonb)', 'acc_recurring_save(jsonb,uuid)', 'acc_recurring_set_status(uuid,text,uuid)',
    'acc_recurring_generate(uuid,date,uuid)', 'acc_cost_center_save(jsonb,uuid)', 'acc_cost_center_archive(uuid,boolean,text,uuid)',
    'acc_import_cost_centers_from_source(uuid)', 'acc_cost_center_list(date,date,text)', 'acc_cost_center_statement(text,date,date,text,boolean)',
    'acc_cost_center_lines(text)', 'acc_ledger_journal_approval(uuid)', 'acc_cost_center_reconciliation(date,date,text)',
    'acc_ledger_voucher_cost_center_trigger()', 'acc_ledger_sync_reversal_cost_centers(uuid,uuid)', 'acc_ledger_sync_voucher_cost_centers(uuid)',
    'acc_ledger_reset_date(date,text)', 'acc_ledger_active_opening()', 'acc_ledger_entry_list(date,date,text,text,integer,integer)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

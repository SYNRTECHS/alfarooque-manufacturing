-- Accounting v18: accounting setup — what a company needs to stop keeping its books in the old ERP (SmartLife) and keep
-- them here from a chosen cutover date.
--
-- Additive and re-runnable. Run after v05–v17 and erp-schema-v02 (posting_status on the ledger copy).
-- Nothing in the ledger copy (erp_smartlife_*) or in the imported documents is written by this file or by its functions.
--
-- What it adds
--   chart of accounts     acc_chart_of_accounts carries where an account came from (source_*), whether it may be posted
--                         to (is_postable) and which fields a user changed here (local_edits). account_type may now be
--                         empty: the ledger copy does not hold an account's type, and a type is never guessed.
--   acc_import_chart_from_source   idempotent copy of the old ERP's chart, keyed by account number. Creates what is
--                         missing, follows renames of accounts nobody edited here, never deletes, never overwrites a
--                         name or type edited here.
--   acc_update_account    the only way the setup screens change an account (name, type, postable, active), audited.
--   acc_set_posting_account   maps one of the nine posting keys to an account, with validation and audit.
--   acc_save_tax_code     add / edit / deactivate a tax code. A code is never deleted; the rate and type of a code that
--                         is used on a document line cannot change.
--   fiscal periods        acc_create_fiscal_year_periods, acc_close_period, acc_reopen_period (reason + audit), and
--                         acc_assert_period_open: no journal may be posted with a date inside a closed period.
--   acc_post_journal      RE-CREATED with ONE added statement (the period check) and nothing else changed. Its body is
--                         copied exactly from supabase/acc-schema-v05-native-documents.sql, the only and therefore
--                         newest migration that defines it (v12 and v14 only call it).
--   acc_set_cutover_date  the cutover date is set through a function with validation and audit, not a bare update.
--   opening balances      acc_opening_balance_preview (read-only), acc_post_opening_balance (exactly one native journal
--                         entry, source_type 'opening_balance'), acc_reverse_opening_balance (explicit, with a reason).
--   acc_native_trial_balance   opening / movement / closing per account over acc_journal_lines, with hierarchy totals.
--   acc_setup_status      what is configured, in one read.
--
-- Rules (the functions below are the single definition; the app only displays them)
--   Balance taken from the ledger copy (reproduces the old ERP's own trial balance):
--     posted entries only (posting_status 'unposted' is left out);
--     opening of the fiscal year Y that contains the cutover date = net per account of the 'open_dailymove' entries
--     dated in Y; movement = every other entry dated from the first day of Y to the day before the cutover;
--     balance = opening + movement; nothing dated before Y is added.
--     So a cutover on the first day of Y carries exactly the old ERP's own year-opening entry, and a cutover inside Y
--     carries that plus the year so far, profit-and-loss accounts included (the year is not closed by software).
--     When the old ERP has no year-opening entry for Y the balance cannot be known and posting is refused.
--     Balances are carried exactly as the old ERP stores them (four decimals); nothing is rounded. The opening must
--     balance exactly. The old ERP holds a few entries whose two sides differ by 0.0001, so a balance can be out by
--     less than one halala. Software never plugs that: posting is refused and the preview lists those entries
--     (ids and differences). Only when the difference is below 0.01 may an administrator name the account that takes
--     it (p_rounding_account); it is then posted as its own labelled line and audited. From 0.01 up it is always refused.
--   Hierarchy: the ledger copy holds no parent. A parent is derived from the numbering only: the account whose number
--     is the longest proper prefix of this account's number, when such an account exists. Otherwise no parent is set.
--   Posting-account type rule: sales → Revenue; output_vat → Liability; receivables → Asset; purchases → Expense or
--     Asset; input_vat → Asset or Liability; payables → Liability; inventory, cash, bank → Asset. The account must
--     exist, be active and postable. Two keys may not share an account, except input_vat and output_vat.
--
-- Rollback (safe while no opening balance has been posted):
--   re-run acc-schema-v05-native-documents.sql's definition of acc_post_journal (removes the period check);
--   drop function if exists acc_setup_status, acc_native_trial_balance, acc_reverse_opening_balance, acc_post_opening_balance,
--     acc_opening_balance_preview, acc_set_cutover_date, acc_reopen_period, acc_close_period, acc_create_fiscal_year_periods,
--     acc_assert_period_open, acc_tax_codes_list, acc_save_tax_code, acc_tax_code_usage, acc_set_posting_account,
--     acc_update_account, acc_import_chart_from_source, acc_source_chart, acc_posting_type_ok, acc_certain_account_type,
--     acc_fiscal_year_start, acc_post_journal_by_account;
--   drop table if exists acc_opening_balances, acc_setup_audit;
--   Added columns are nullable/defaulted and can stay. account_type can be made NOT NULL again once every row has one.

begin;

-- ------------------------------------------------------------------ structure
alter table acc_chart_of_accounts
  add column if not exists is_postable boolean not null default true,
  add column if not exists source_system text,
  add column if not exists source_account_id text,
  add column if not exists source_account_number text,
  add column if not exists source_name text,
  add column if not exists source_account_type text,
  add column if not exists imported_at timestamptz,
  add column if not exists local_edits text[] not null default '{}'::text[];

-- An imported account has no type until the old ERP supplies one that maps with certainty or a user sets it.
alter table acc_chart_of_accounts alter column account_type drop not null;

comment on column acc_chart_of_accounts.is_postable is 'false = a heading that only totals the accounts below it; journals cannot be mapped or posted to it by setup.';
comment on column acc_chart_of_accounts.local_edits is 'Fields changed in this app (name, account_type, is_postable, is_active). The chart import never overwrites them.';
comment on column acc_chart_of_accounts.source_account_number is 'Account number in the old ERP this row was imported from or linked to.';

create unique index if not exists acc_coa_source_uk on acc_chart_of_accounts (source_system, source_account_number) where source_system is not null;

-- acc_periods exists since inv-schema-v02; created here only where that file was never applied.
create table if not exists acc_periods (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  start_date  date not null,
  end_date    date not null,
  is_closed   boolean not null default false,
  created_at  timestamptz not null default now()
);
alter table acc_periods
  add column if not exists fiscal_year integer,
  add column if not exists closed_at timestamptz,
  add column if not exists closed_by uuid,
  add column if not exists close_reason text,
  add column if not exists reopened_at timestamptz,
  add column if not exists reopened_by uuid,
  add column if not exists reopen_reason text;
create index if not exists acc_periods_range_idx on acc_periods (start_date, end_date);

create table if not exists acc_setup_audit (
  id     bigint generated always as identity primary key,
  area   text not null check (area in ('chart', 'posting_account', 'tax_code', 'period', 'cutover', 'opening_balance')),
  action text not null,
  ref    text,
  actor  uuid,
  detail jsonb not null default '{}'::jsonb,
  at     timestamptz not null default now()
);
create index if not exists acc_setup_audit_area_idx on acc_setup_audit (area, at);

create table if not exists acc_opening_balances (
  id                 uuid primary key default gen_random_uuid(),
  cutover_date       date not null,
  entry_id           uuid not null references acc_journal_entries(id),
  total              numeric not null,
  line_count         integer not null,
  source_fingerprint text,
  source_summary     jsonb not null default '{}'::jsonb,
  posted_by          uuid,
  posted_at          timestamptz not null default now(),
  reversed_at        timestamptz,
  reversed_by        uuid,
  reversal_reason    text,
  reversal_entry_id  uuid references acc_journal_entries(id)
);
alter table acc_opening_balances
  add column if not exists rounding_account_id uuid references acc_chart_of_accounts(id),
  add column if not exists rounding_amount numeric not null default 0;
-- At most one opening balance is in force at any time.
create unique index if not exists acc_opening_balances_active_uk on acc_opening_balances ((reversed_at is null)) where reversed_at is null;

alter table acc_setup_audit enable row level security;
alter table acc_opening_balances enable row level security;

-- ------------------------------------------------------------------ helpers
-- First day of the fiscal year that contains p_date (acc_settings.fiscal_year_start, 'MM-DD', default 1 January).
create or replace function acc_fiscal_year_start(p_date date) returns date language plpgsql stable as $$
declare v_mmdd text; v_start date;
begin
  if p_date is null then raise exception 'ACC:INVALID_DATE'; end if;
  v_mmdd := coalesce(nullif((select fiscal_year_start from acc_settings limit 1), ''), '01-01');
  if v_mmdd !~ '^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' or v_mmdd in ('02-29', '02-30', '02-31', '04-31', '06-31', '09-31', '11-31') then
    raise exception 'ACC:INVALID_FISCAL_YEAR_START';
  end if;
  v_start := make_date(extract(year from p_date)::integer, split_part(v_mmdd, '-', 1)::integer, split_part(v_mmdd, '-', 2)::integer);
  if v_start > p_date then v_start := (v_start - interval '1 year')::date; end if;
  return v_start;
end $$;

-- The old ERP's account types that map to exactly one type here. 'Liabilities' is not in the list on purpose: the old
-- ERP keeps equity under it, and which of those accounts are equity is the accountant's decision.
create or replace function acc_certain_account_type(p_source_type text) returns text language sql immutable as $$
  select case lower(trim(coalesce(p_source_type, '')))
    when 'assets' then 'Asset' when 'cost of goods sold' then 'Expense' when 'expenses' then 'Expense'
    when 'net sales' then 'Revenue' when 'income' then 'Revenue' else null end;
$$;

create or replace function acc_posting_type_ok(p_key text, p_type text) returns boolean language sql immutable as $$
  select coalesce(case p_key
    when 'sales' then p_type = 'Revenue'
    when 'output_vat' then p_type = 'Liability'
    when 'receivables' then p_type = 'Asset'
    when 'purchases' then p_type in ('Expense', 'Asset')
    when 'input_vat' then p_type in ('Asset', 'Liability')
    when 'payables' then p_type = 'Liability'
    when 'inventory' then p_type = 'Asset'
    when 'cash' then p_type = 'Asset'
    when 'bank' then p_type = 'Asset'
    else false end, false);
$$;

-- The old ERP's chart as the database holds it: the synced account list, plus any account that appears only on ledger
-- lines. Parent and type come back only when the synced payload carries them.
create or replace function acc_source_chart()
returns table (account_number text, account_name text, source_account_id text, source_parent_id text, source_account_type text)
language plpgsql stable as $$
begin
  return query
  with bal as (
    select b.account_number as num, max(b.account_name) as nm, max(b.external_id) as sid,
           max(nullif(nullif(b.raw_payload->>'parent_id', ''), '0')) as pid,
           max(nullif(b.raw_payload->>'account_type_name', '')) as typ
      from erp_smartlife_account_balances b
     where b.tenant_id = 'alfarooque' and b.source_system = 'smartlife' and coalesce(b.account_number, '') <> ''
     group by b.account_number),
  led as (
    select l.account_number as num, max(l.account_name) as nm, max(l.account_id) as sid
      from erp_smartlife_journal_lines l
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and coalesce(l.account_number, '') <> ''
       and not exists (select 1 from bal where bal.num = l.account_number)
     group by l.account_number)
  select bal.num, bal.nm, bal.sid, bal.pid, bal.typ from bal
  union all
  select led.num, led.nm, led.sid, null::text, null::text from led;
end $$;

-- ------------------------------------------------------------------ chart of accounts
create or replace function acc_import_chart_from_source(p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_source integer; v_created integer; v_linked integer; v_renamed integer; v_typed integer; v_parents integer := 0; v_n integer;
        v_headings integer; v_result jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('acc_chart_import'));
  select count(*) into v_source from acc_source_chart();
  if v_source = 0 then raise exception 'ACC:SOURCE_CHART_EMPTY'; end if;

  -- 1. accounts that do not exist here yet
  insert into acc_chart_of_accounts (account_code, name, name_ar, account_type, source_system, source_account_id, source_account_number,
                                     source_name, source_account_type, imported_at)
  select s.account_number, coalesce(nullif(trim(s.account_name), ''), s.account_number),
         case when s.account_name ~ '[؀-ۿ]' then trim(s.account_name) end,
         acc_certain_account_type(s.source_account_type), 'smartlife', s.source_account_id, s.account_number, s.account_name,
         s.source_account_type, now()
    from acc_source_chart() s
   where not exists (select 1 from acc_chart_of_accounts c where c.account_code = s.account_number);
  get diagnostics v_created = row_count;

  -- 2. accounts that were created here by hand with the same number: linked, and everything typed here is kept
  update acc_chart_of_accounts c
     set source_system = 'smartlife', source_account_id = s.source_account_id, source_account_number = s.account_number,
         source_name = s.account_name, source_account_type = s.source_account_type, imported_at = now(), updated_at = now(),
         local_edits = array(select distinct e from unnest(c.local_edits || array['name', 'account_type', 'is_postable']) e order by e)
    from acc_source_chart() s
   where c.account_code = s.account_number and c.source_system is null;
  get diagnostics v_linked = row_count;

  -- 3. renamed in the old ERP and not edited here: follow the rename
  update acc_chart_of_accounts c
     set name = coalesce(nullif(trim(s.account_name), ''), s.account_number),
         name_ar = case when s.account_name ~ '[؀-ۿ]' then trim(s.account_name) else c.name_ar end,
         source_name = s.account_name, updated_at = now()
    from acc_source_chart() s
   where c.source_system = 'smartlife' and c.source_account_number = s.account_number and not ('name' = any (c.local_edits))
     and c.name is distinct from coalesce(nullif(trim(s.account_name), ''), s.account_number);
  get diagnostics v_renamed = row_count;
  update acc_chart_of_accounts c
     set source_name = s.account_name, source_account_id = s.source_account_id, source_account_type = s.source_account_type
    from acc_source_chart() s
   where c.source_system = 'smartlife' and c.source_account_number = s.account_number
     and (c.source_name is distinct from s.account_name or c.source_account_id is distinct from s.source_account_id
          or c.source_account_type is distinct from s.source_account_type);

  -- 4. a type is set only when the old ERP supplies one that maps with certainty and nobody chose a type here
  update acc_chart_of_accounts c
     set account_type = acc_certain_account_type(c.source_account_type), updated_at = now()
   where c.source_system = 'smartlife' and c.account_type is null and not ('account_type' = any (c.local_edits))
     and acc_certain_account_type(c.source_account_type) is not null;
  get diagnostics v_typed = row_count;

  -- 5. parents: the old ERP's own parent when the payload carries it, otherwise the longest existing proper prefix
  update acc_chart_of_accounts c
     set parent_id = p.id, updated_at = now()
    from acc_source_chart() s
    join acc_chart_of_accounts p on p.source_system = 'smartlife' and p.source_account_id = s.source_parent_id
   where c.source_system = 'smartlife' and c.source_account_number = s.account_number and c.parent_id is null
     and s.source_parent_id is not null and p.id <> c.id;
  get diagnostics v_n = row_count;
  v_parents := v_parents + v_n;
  update acc_chart_of_accounts c
     set parent_id = x.parent_id, updated_at = now()
    from (select ch.id,
                 (select p.id from acc_chart_of_accounts p
                   where p.source_system = 'smartlife' and p.id <> ch.id and length(p.account_code) < length(ch.account_code)
                     and left(ch.account_code, length(p.account_code)) = p.account_code
                   order by length(p.account_code) desc limit 1) as parent_id
            from acc_chart_of_accounts ch
           where ch.source_system = 'smartlife' and ch.parent_id is null) x
   where c.id = x.id and x.parent_id is not null;
  get diagnostics v_n = row_count;
  v_parents := v_parents + v_n;

  -- 6. an account with accounts below it and no entries of its own is a heading
  update acc_chart_of_accounts c
     set is_postable = false, updated_at = now()
   where c.source_system = 'smartlife' and c.is_postable and not ('is_postable' = any (c.local_edits))
     and exists (select 1 from acc_chart_of_accounts k where k.parent_id = c.id)
     and not exists (select 1 from acc_journal_lines l where l.account_id = c.id)
     and not exists (select 1 from acc_posting_accounts pa where pa.account_id = c.id)
     and not exists (select 1 from erp_smartlife_journal_lines sl
                      where sl.tenant_id = 'alfarooque' and sl.source_system = 'smartlife' and sl.account_number = c.account_code);
  get diagnostics v_headings = row_count;

  v_result := jsonb_build_object(
    'source_accounts', v_source, 'created', v_created, 'linked_existing', v_linked, 'renamed', v_renamed, 'types_set', v_typed,
    'parents_set', v_parents, 'headings_marked', v_headings,
    'kept_local_names', (select count(*) from acc_chart_of_accounts c join acc_source_chart() s on s.account_number = c.source_account_number
                          where c.source_system = 'smartlife' and 'name' = any (c.local_edits)
                            and c.name is distinct from coalesce(nullif(trim(s.account_name), ''), s.account_number)),
    'without_type', (select count(*) from acc_chart_of_accounts where source_system = 'smartlife' and account_type is null),
    'no_longer_in_source', (select count(*) from acc_chart_of_accounts c where c.source_system = 'smartlife'
                             and not exists (select 1 from acc_source_chart() s where s.account_number = c.source_account_number)),
    'accounts', (select count(*) from acc_chart_of_accounts));
  insert into acc_setup_audit (area, action, actor, detail) values ('chart', 'import', p_actor, v_result);
  return v_result;
end $$;

-- Name, type, postable and active of one account. p_patch carries only the fields to change;
-- apply_type_to_untyped_descendants also gives the chosen type to every account below that has none yet.
create or replace function acc_update_account(p_id uuid, p_patch jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_old acc_chart_of_accounts%rowtype; v_new acc_chart_of_accounts%rowtype; v_name text; v_name_ar text; v_type text;
        v_postable boolean; v_active boolean; v_edits text[]; v_key text; v_cascaded integer := 0;
begin
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  select * into v_old from acc_chart_of_accounts where id = p_id for update;
  if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  v_name := case when p_patch ? 'name' then nullif(trim(p_patch->>'name'), '') else v_old.name end;
  if v_name is null then raise exception 'ACC:ACCOUNT_NAME_REQUIRED'; end if;
  if length(v_name) > 200 then raise exception 'ACC:ACCOUNT_NAME_TOO_LONG'; end if;
  v_name_ar := case when p_patch ? 'name_ar' then nullif(trim(p_patch->>'name_ar'), '') else v_old.name_ar end;
  v_type := case when p_patch ? 'account_type' then nullif(trim(p_patch->>'account_type'), '') else v_old.account_type end;
  if v_type is not null and v_type not in ('Asset', 'Liability', 'Equity', 'Revenue', 'Expense') then raise exception 'ACC:INVALID_ACCOUNT_TYPE'; end if;
  if (p_patch ? 'is_postable' and jsonb_typeof(p_patch->'is_postable') <> 'boolean')
     or (p_patch ? 'is_active' and jsonb_typeof(p_patch->'is_active') <> 'boolean') then raise exception 'ACC:INVALID_PATCH'; end if;
  v_postable := case when p_patch ? 'is_postable' then (p_patch->>'is_postable')::boolean else v_old.is_postable end;
  v_active := case when p_patch ? 'is_active' then (p_patch->>'is_active')::boolean else v_old.is_active end;

  for v_key in select key from acc_posting_accounts where account_id = p_id order by key loop
    if not v_active or not v_postable then raise exception 'ACC:ACCOUNT_IS_MAPPED:%', v_key; end if;
    if not acc_posting_type_ok(v_key, v_type) then raise exception 'ACC:ACCOUNT_TYPE_NOT_PLAUSIBLE:%', v_key; end if;
  end loop;
  if v_old.is_postable and not v_postable and exists (select 1 from acc_journal_lines where account_id = p_id) then
    raise exception 'ACC:ACCOUNT_HAS_ENTRIES';
  end if;

  v_edits := v_old.local_edits;
  if (v_name is distinct from v_old.name or v_name_ar is distinct from v_old.name_ar) and not ('name' = any (v_edits)) then v_edits := v_edits || 'name'::text; end if;
  if v_type is distinct from v_old.account_type and not ('account_type' = any (v_edits)) then v_edits := v_edits || 'account_type'::text; end if;
  if v_postable is distinct from v_old.is_postable and not ('is_postable' = any (v_edits)) then v_edits := v_edits || 'is_postable'::text; end if;
  if v_active is distinct from v_old.is_active and not ('is_active' = any (v_edits)) then v_edits := v_edits || 'is_active'::text; end if;

  update acc_chart_of_accounts
     set name = v_name, name_ar = v_name_ar, account_type = v_type, is_postable = v_postable, is_active = v_active,
         local_edits = v_edits, updated_at = now()
   where id = p_id returning * into v_new;

  if coalesce((p_patch->>'apply_type_to_untyped_descendants')::boolean, false) and v_type is not null then
    with recursive below as (
      select id from acc_chart_of_accounts where parent_id = p_id
      union
      select c.id from acc_chart_of_accounts c join below b on c.parent_id = b.id)
    update acc_chart_of_accounts c
       set account_type = v_type, updated_at = now(),
           local_edits = case when 'account_type' = any (c.local_edits) then c.local_edits else c.local_edits || 'account_type'::text end
      from below b
     where c.id = b.id and c.account_type is null;
    get diagnostics v_cascaded = row_count;
  end if;

  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('chart', 'update', p_id::text, p_actor, jsonb_build_object(
    'account_code', v_old.account_code,
    'before', jsonb_build_object('name', v_old.name, 'name_ar', v_old.name_ar, 'account_type', v_old.account_type, 'is_postable', v_old.is_postable, 'is_active', v_old.is_active),
    'after', jsonb_build_object('name', v_new.name, 'name_ar', v_new.name_ar, 'account_type', v_new.account_type, 'is_postable', v_new.is_postable, 'is_active', v_new.is_active),
    'descendants_typed', v_cascaded));
  return jsonb_build_object('account', to_jsonb(v_new), 'descendants_typed', v_cascaded);
end $$;

-- ------------------------------------------------------------------ posting accounts
create or replace function acc_set_posting_account(p_key text, p_account uuid, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_acc acc_chart_of_accounts%rowtype; v_old uuid; v_other text;
begin
  if p_key is null or p_key not in ('sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'inventory', 'cash', 'bank') then
    raise exception 'ACC:INVALID_POSTING_KEY';
  end if;
  perform pg_advisory_xact_lock(hashtext('acc_posting_accounts'));
  select * into v_acc from acc_chart_of_accounts where id = p_account;
  if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  if not v_acc.is_active then raise exception 'ACC:ACCOUNT_INACTIVE'; end if;
  if not v_acc.is_postable then raise exception 'ACC:ACCOUNT_NOT_POSTABLE'; end if;
  if v_acc.account_type is null then raise exception 'ACC:ACCOUNT_TYPE_MISSING'; end if;
  if not acc_posting_type_ok(p_key, v_acc.account_type) then raise exception 'ACC:ACCOUNT_TYPE_NOT_PLAUSIBLE:%', p_key; end if;
  select key into v_other from acc_posting_accounts
   where account_id = p_account and key <> p_key
     and not (p_key in ('input_vat', 'output_vat') and key in ('input_vat', 'output_vat'))
   order by key limit 1;
  if v_other is not null then raise exception 'ACC:ACCOUNT_ALREADY_MAPPED:%', v_other; end if;

  select account_id into v_old from acc_posting_accounts where key = p_key for update;
  if v_old = p_account then
    return jsonb_build_object('key', p_key, 'account_id', p_account, 'changed', false);
  end if;
  -- Entries already posted through this key stay on the old account, and a later reversal would post to the new one.
  if v_old is not null and exists (
       select 1 from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
        where l.account_id = v_old and coalesce(e.source_type, '') not in ('opening_balance', 'opening_balance_reversal')) then
    raise exception 'ACC:POSTING_ACCOUNT_IN_USE';
  end if;
  insert into acc_posting_accounts (key, account_id, updated_at) values (p_key, p_account, now())
  on conflict (key) do update set account_id = excluded.account_id, updated_at = now();
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('posting_account', case when v_old is null then 'map' else 'remap' end, p_key, p_actor,
          jsonb_build_object('from_account_id', v_old, 'to_account_id', p_account, 'account_code', v_acc.account_code, 'account_type', v_acc.account_type));
  return jsonb_build_object('key', p_key, 'account_id', p_account, 'changed', true);
end $$;

-- ------------------------------------------------------------------ tax codes
-- Document lines that carry this code, across every table that has a tax_code_id column.
create or replace function acc_tax_code_usage(p_id uuid) returns bigint language plpgsql stable as $$
declare v_total bigint := 0; v_n bigint; v_table text;
begin
  for v_table in
    select c.table_name from information_schema.columns c
      join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
     where c.table_schema = current_schema() and c.column_name = 'tax_code_id' order by c.table_name
  loop
    execute format('select count(*) from %I where tax_code_id = $1', v_table) into v_n using p_id;
    v_total := v_total + v_n;
  end loop;
  return v_total;
end $$;

create or replace function acc_tax_codes_list() returns jsonb language sql stable as $$
  select coalesce(jsonb_agg(to_jsonb(t) || jsonb_build_object('usage', acc_tax_code_usage(t.id)) order by t.is_active desc, t.code), '[]'::jsonb)
    from acc_tax_codes t;
$$;

-- Add (no id) or edit (id). Deactivate with is_active false. There is no delete.
create or replace function acc_save_tax_code(p_payload jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_id uuid; v_old acc_tax_codes%rowtype; v_new acc_tax_codes%rowtype; v_code text; v_name text; v_name_ar text; v_rate numeric; v_type text;
        v_active boolean; v_usage bigint := 0;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  v_id := nullif(p_payload->>'id', '')::uuid;
  if v_id is not null then
    select * into v_old from acc_tax_codes where id = v_id for update;
    if not found then raise exception 'ACC:TAX_CODE_NOT_FOUND'; end if;
    v_usage := acc_tax_code_usage(v_id);
  end if;
  v_code := case when p_payload ? 'code' or v_id is null then nullif(trim(p_payload->>'code'), '') else v_old.code end;
  v_name := case when p_payload ? 'name' or v_id is null then nullif(trim(p_payload->>'name'), '') else v_old.name end;
  v_name_ar := case when p_payload ? 'name_ar' or v_id is null then nullif(trim(p_payload->>'name_ar'), '') else v_old.name_ar end;
  v_type := case when p_payload ? 'tax_type' or v_id is null then coalesce(nullif(trim(p_payload->>'tax_type'), ''), 'vat') else coalesce(v_old.tax_type, 'vat') end;
  v_active := case when p_payload ? 'is_active' then (p_payload->>'is_active')::boolean when v_id is null then true else v_old.is_active end;
  if p_payload ? 'rate_pct' or v_id is null then
    if coalesce(trim(p_payload->>'rate_pct'), '') !~ '^[0-9]{1,3}(\.[0-9]{1,4})?$' then raise exception 'ACC:INVALID_TAX_RATE'; end if;
    v_rate := (p_payload->>'rate_pct')::numeric;
  else
    v_rate := v_old.rate_pct;
  end if;
  if v_code is null or length(v_code) > 30 then raise exception 'ACC:TAX_CODE_REQUIRED'; end if;
  if v_name is null or length(v_name) > 120 then raise exception 'ACC:TAX_NAME_REQUIRED'; end if;
  if v_type not in ('vat', 'exempt', 'zero_rated', 'out_of_scope') then raise exception 'ACC:INVALID_TAX_TYPE'; end if;
  if v_rate < 0 or v_rate >= 100 then raise exception 'ACC:INVALID_TAX_RATE'; end if;
  if v_type <> 'vat' and v_rate <> 0 then raise exception 'ACC:TAX_RATE_MUST_BE_ZERO'; end if;
  if v_active is null then raise exception 'ACC:INVALID_PATCH'; end if;
  if exists (select 1 from acc_tax_codes where lower(code) = lower(v_code) and (v_id is null or id <> v_id)) then raise exception 'ACC:TAX_CODE_EXISTS'; end if;
  if v_id is not null and v_usage > 0 and (v_rate <> v_old.rate_pct or v_type is distinct from coalesce(v_old.tax_type, 'vat')) then
    raise exception 'ACC:TAX_CODE_IN_USE';
  end if;

  if v_id is null then
    insert into acc_tax_codes (code, name, name_ar, rate_pct, tax_type, is_active) values (v_code, v_name, v_name_ar, v_rate, v_type, v_active)
    returning * into v_new;
  else
    update acc_tax_codes set code = v_code, name = v_name, name_ar = v_name_ar, rate_pct = v_rate, tax_type = v_type, is_active = v_active
     where id = v_id returning * into v_new;
  end if;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('tax_code', case when v_id is null then 'add' when v_old.is_active and not v_new.is_active then 'deactivate'
                           when not v_old.is_active and v_new.is_active then 'reactivate' else 'edit' end,
          v_new.id::text, p_actor,
          jsonb_build_object('before', case when v_id is null then null else to_jsonb(v_old) end, 'after', to_jsonb(v_new), 'usage', v_usage));
  return jsonb_build_object('tax_code', to_jsonb(v_new) || jsonb_build_object('usage', v_usage));
end $$;

-- ------------------------------------------------------------------ fiscal periods
-- Twelve monthly periods of the fiscal year that starts in calendar year p_year. Existing periods are kept.
create or replace function acc_create_fiscal_year_periods(p_year integer, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_start date; v_from date; v_to date; v_created integer := 0; v_existing integer := 0; i integer;
begin
  if p_year is null or p_year < 2000 or p_year > 2100 then raise exception 'ACC:INVALID_YEAR'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_periods'));
  v_start := acc_fiscal_year_start(make_date(p_year, 12, 31));
  if extract(year from v_start)::integer <> p_year then v_start := (v_start + interval '1 year')::date; end if;
  for i in 0..11 loop
    v_from := (v_start + make_interval(months => i))::date;
    v_to := (v_start + make_interval(months => i + 1) - interval '1 day')::date;
    if exists (select 1 from acc_periods where start_date = v_from and end_date = v_to) then
      v_existing := v_existing + 1;
    else
      if exists (select 1 from acc_periods where start_date <= v_to and end_date >= v_from) then raise exception 'ACC:PERIOD_OVERLAP'; end if;
      insert into acc_periods (name, start_date, end_date, fiscal_year) values (to_char(v_from, 'YYYY-MM'), v_from, v_to, p_year);
      v_created := v_created + 1;
    end if;
  end loop;
  if v_created > 0 then
    insert into acc_setup_audit (area, action, ref, actor, detail)
    values ('period', 'create_year', p_year::text, p_actor, jsonb_build_object('created', v_created, 'already_there', v_existing, 'first_day', v_start));
  end if;
  return jsonb_build_object('fiscal_year', p_year, 'first_day', v_start, 'created', v_created, 'already_there', v_existing);
end $$;

create or replace function acc_close_period(p_id uuid, p_reason text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_period acc_periods%rowtype;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_period from acc_periods where id = p_id for update;
  if not found then raise exception 'ACC:PERIOD_NOT_FOUND'; end if;
  if v_period.is_closed then raise exception 'ACC:PERIOD_ALREADY_CLOSED'; end if;
  update acc_periods set is_closed = true, closed_at = now(), closed_by = p_actor, close_reason = trim(p_reason) where id = p_id returning * into v_period;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('period', 'close', p_id::text, p_actor, jsonb_build_object('name', v_period.name, 'start_date', v_period.start_date, 'end_date', v_period.end_date, 'reason', trim(p_reason)));
  return jsonb_build_object('period', to_jsonb(v_period));
end $$;

create or replace function acc_reopen_period(p_id uuid, p_reason text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_period acc_periods%rowtype;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_period from acc_periods where id = p_id for update;
  if not found then raise exception 'ACC:PERIOD_NOT_FOUND'; end if;
  if not v_period.is_closed then raise exception 'ACC:PERIOD_NOT_CLOSED'; end if;
  update acc_periods set is_closed = false, reopened_at = now(), reopened_by = p_actor, reopen_reason = trim(p_reason) where id = p_id returning * into v_period;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('period', 'reopen', p_id::text, p_actor, jsonb_build_object('name', v_period.name, 'start_date', v_period.start_date, 'end_date', v_period.end_date, 'reason', trim(p_reason)));
  return jsonb_build_object('period', to_jsonb(v_period));
end $$;

-- The period lock. Every native posting passes through it.
create or replace function acc_assert_period_open(p_date date) returns void language plpgsql stable as $$
declare v_name text;
begin
  select name into v_name from acc_periods where is_closed and p_date between start_date and end_date order by start_date limit 1;
  if found then raise exception 'ACC:PERIOD_CLOSED' using detail = 'Period ' || v_name || ' is closed.'; end if;
end $$;

-- Copied exactly from supabase/acc-schema-v05-native-documents.sql. The ONLY change is the first statement of the body
-- (perform acc_assert_period_open(p_date);).
-- Balanced journal entry from [{key, debit, credit, description}]. Zero lines are skipped.
create or replace function acc_post_journal(p_date date, p_description text, p_reference text, p_source_type text, p_source_id uuid,
                                            p_lines jsonb, p_actor uuid, p_reverses uuid default null)
returns uuid language plpgsql as $$
declare v_id uuid; v_line jsonb; v_account uuid; v_dr numeric := 0; v_cr numeric := 0; v_number text;
begin
  perform acc_assert_period_open(p_date);
  for v_line in select value from jsonb_array_elements(p_lines) loop
    v_dr := v_dr + coalesce((v_line->>'debit')::numeric, 0);
    v_cr := v_cr + coalesce((v_line->>'credit')::numeric, 0);
  end loop;
  if v_dr <> v_cr or v_dr <= 0 then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  v_number := acc_next_document_number('journal', extract(year from p_date)::integer,
                coalesce(nullif((select journal_prefix from acc_settings limit 1), ''), 'JE-'));
  insert into acc_journal_entries (journal_number, entry_date, description, reference, status, currency, total_debit, total_credit,
                                   created_by, posted_at, source_type, source_id, reverses_entry_id)
  values (v_number, p_date, p_description, p_reference, 'Posted', 'SAR', v_dr, v_cr, p_actor, now(), p_source_type, p_source_id, p_reverses)
  returning id into v_id;
  for v_line in select value from jsonb_array_elements(p_lines) loop
    if coalesce((v_line->>'debit')::numeric, 0) = 0 and coalesce((v_line->>'credit')::numeric, 0) = 0 then continue; end if;
    select account_id into v_account from acc_posting_accounts where key = v_line->>'key';
    if v_account is null then raise exception 'ACC:POSTING_ACCOUNT_MISSING:%', v_line->>'key'; end if;
    insert into acc_journal_lines (entry_id, account_id, description, debit, credit)
    values (v_id, v_account, v_line->>'description', coalesce((v_line->>'debit')::numeric, 0), coalesce((v_line->>'credit')::numeric, 0));
  end loop;
  return v_id;
end $$;

-- The opening balance posts to accounts, not to posting keys, so it cannot go through acc_post_journal. This is the
-- same entry writer for lines of [{account_id, debit, credit, description}]: same period lock, same balance rule, same
-- journal numbering. Used only by the opening balance and its reversal.
create or replace function acc_post_journal_by_account(p_date date, p_description text, p_reference text, p_source_type text, p_source_id uuid,
                                                       p_lines jsonb, p_actor uuid, p_reverses uuid default null)
returns uuid language plpgsql as $$
declare v_id uuid; v_dr numeric; v_cr numeric; v_number text;
begin
  perform acc_assert_period_open(p_date);
  select coalesce(sum((value->>'debit')::numeric), 0), coalesce(sum((value->>'credit')::numeric), 0) into v_dr, v_cr from jsonb_array_elements(p_lines);
  if v_dr <> v_cr or v_dr <= 0 then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  if exists (select 1 from jsonb_array_elements(p_lines) where (value->>'debit')::numeric < 0 or (value->>'credit')::numeric < 0) then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  v_number := acc_next_document_number('journal', extract(year from p_date)::integer,
                coalesce(nullif((select journal_prefix from acc_settings limit 1), ''), 'JE-'));
  insert into acc_journal_entries (journal_number, entry_date, description, reference, status, currency, total_debit, total_credit,
                                   created_by, posted_at, source_type, source_id, reverses_entry_id)
  values (v_number, p_date, p_description, p_reference, 'Posted', 'SAR', v_dr, v_cr, p_actor, now(), p_source_type, p_source_id, p_reverses)
  returning id into v_id;
  insert into acc_journal_lines (entry_id, account_id, description, debit, credit)
  select v_id, (value->>'account_id')::uuid, value->>'description', (value->>'debit')::numeric, (value->>'credit')::numeric
    from jsonb_array_elements(p_lines)
   where (value->>'debit')::numeric <> 0 or (value->>'credit')::numeric <> 0;
  return v_id;
end $$;

-- ------------------------------------------------------------------ cutover date
create or replace function acc_set_cutover_date(p_date date, p_reason text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_old date; v_id uuid; v_before bigint;
begin
  if p_date is null then raise exception 'ACC:CUTOVER_DATE_REQUIRED'; end if;
  if p_date < date '2000-01-01' or p_date > date '2100-12-31' then raise exception 'ACC:INVALID_DATE'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_opening_balance'));
  select id, cutover_date into v_id, v_old from acc_settings order by updated_at limit 1 for update;
  if v_id is not null and v_old = p_date then return jsonb_build_object('cutover_date', p_date, 'changed', false); end if;
  if v_old is not null and nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  if exists (select 1 from acc_opening_balances where reversed_at is null) then raise exception 'ACC:OPENING_ALREADY_POSTED'; end if;
  -- Native books start on the cutover date. Entries dated before it would fall out of every report. (The two entries of
  -- an opening balance that was reversed cancel each other and do not count.)
  select count(*) into v_before from acc_journal_entries e where e.status = 'Posted' and e.entry_date < p_date
    and not exists (select 1 from acc_opening_balances o where o.reversed_at is not null and (o.entry_id = e.id or o.reversal_entry_id = e.id));
  if v_before > 0 then raise exception 'ACC:NATIVE_ENTRIES_BEFORE_CUTOVER' using detail = v_before || ' posted native journal entries are dated before ' || p_date || '.'; end if;
  perform acc_assert_period_open(p_date);
  if v_id is null then
    insert into acc_settings (cutover_date) values (p_date);
  else
    update acc_settings set cutover_date = p_date, updated_at = now() where id = v_id;
  end if;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('cutover', case when v_old is null then 'set' else 'change' end, p_date::text, p_actor,
          jsonb_build_object('from', v_old, 'to', p_date, 'reason', nullif(trim(p_reason), '')));
  return jsonb_build_object('cutover_date', p_date, 'previous', v_old, 'changed', true);
end $$;

-- ------------------------------------------------------------------ opening balances
-- Read-only. Balance of every account of the old ERP as of the day before p_cutover, the native account each maps to
-- (by account number), what stops posting, and the totals. "balance" includes the accounts below; "own" is what the
-- opening journal would post to this account itself.
create or replace function acc_opening_balance_preview(p_cutover date) returns jsonb language plpgsql stable as $$
declare v_fy_start date; v_fy_end date; v_rows jsonb; v_debit numeric; v_credit numeric; v_lines integer; v_unmapped integer; v_inactive integer;
        v_not_postable integer; v_untyped integer; v_accounts integer; v_fingerprint text; v_openings integer; v_movement integer; v_unposted integer;
        v_before bigint; v_unsanctioned bigint; v_configured date; v_active acc_opening_balances%rowtype; v_blockers text[] := '{}'; v_closed text;
        v_last date; v_synced timestamptz; v_uneven jsonb; v_uneven_count bigint;
begin
  if p_cutover is null then raise exception 'ACC:CUTOVER_DATE_REQUIRED'; end if;
  v_fy_start := acc_fiscal_year_start(p_cutover);
  v_fy_end := (v_fy_start + interval '1 year')::date;

  select count(*) filter (where e.posting_status is distinct from 'unposted' and e.entry_type = 'open_dailymove' and e.entry_date >= v_fy_start and e.entry_date < v_fy_end),
         count(*) filter (where e.posting_status is distinct from 'unposted' and e.entry_type is distinct from 'open_dailymove' and e.entry_date >= v_fy_start and e.entry_date < p_cutover),
         count(*) filter (where e.posting_status = 'unposted' and e.entry_date >= v_fy_start and e.entry_date < p_cutover),
         max(e.entry_date), max(e.last_synced_at)
    into v_openings, v_movement, v_unposted, v_last, v_synced
    from erp_smartlife_journal_entries e
   where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife';

  with led as (
    select l.account_number as num, sum(case when l.side = 'debit' then l.value else -l.value end) as own
      from erp_smartlife_journal_lines l
      join erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
       and e.posting_status is distinct from 'unposted'
       and ((e.entry_type = 'open_dailymove' and e.entry_date >= v_fy_start and e.entry_date < v_fy_end)
         or (e.entry_type is distinct from 'open_dailymove' and e.entry_date >= v_fy_start and e.entry_date < p_cutover))
     group by l.account_number),
  src as (select s.account_number as num, s.account_name as nm, s.source_account_id as sid from acc_source_chart() s),
  acc as (
    select s.num, s.nm, s.sid, coalesce(o.own, 0) as own,
           coalesce((select sum(d.own) from led d where left(d.num, length(s.num)) = s.num), 0) as rolled,
           (select count(*) from src a where length(a.num) < length(s.num) and left(s.num, length(a.num)) = a.num) as lvl,
           c.id as cid, c.account_code, c.name as cname, c.name_ar as cname_ar, c.account_type, c.is_postable, c.is_active
      from src s
      left join led o on o.num = s.num
      left join acc_chart_of_accounts c on c.account_code = s.num),
  shaped as (
    select a.*, case when a.own = 0 then null when a.cid is null then 'unmapped' when not a.is_active then 'inactive'
                     when not a.is_postable then 'not_postable' end as issue
      from acc a)
  select coalesce(jsonb_agg(jsonb_build_object(
           'account_number', num, 'account_name', nm, 'source_account_id', sid, 'level', lvl,
           'own_balance', own, 'own_debit', greatest(own, 0), 'own_credit', greatest(-own, 0),
           'balance', rolled, 'debit', greatest(rolled, 0), 'credit', greatest(-rolled, 0),
           'native_account_id', cid, 'native_name', cname, 'native_name_ar', cname_ar, 'account_type', account_type,
           'is_postable', is_postable, 'is_active', is_active, 'issue', issue) order by num collate "C"), '[]'::jsonb),
         coalesce(sum(greatest(own, 0)), 0), coalesce(sum(greatest(-own, 0)), 0), count(*) filter (where own <> 0),
         count(*) filter (where issue = 'unmapped'), count(*) filter (where issue = 'inactive'), count(*) filter (where issue = 'not_postable'),
         count(*) filter (where own <> 0 and cid is not null and account_type is null), count(*),
         md5(coalesce(string_agg(num || ':' || own::text, ',' order by num collate "C") filter (where own <> 0), ''))
    into v_rows, v_debit, v_credit, v_lines, v_unmapped, v_inactive, v_not_postable, v_untyped, v_accounts, v_fingerprint
    from shaped;

  -- Entries of the old ERP, among those counted above, whose own two sides do not agree: the cause of any difference.
  select coalesce(jsonb_agg(jsonb_build_object('entry_id', x.entry_id, 'entry_date', x.entry_date, 'entry_type', x.entry_type, 'difference', x.diff)
                            order by x.entry_date, x.entry_id) filter (where x.rn <= 50), '[]'::jsonb), count(*)
    into v_uneven, v_uneven_count
    from (select e.entry_id, e.entry_date, e.entry_type, sum(case when l.side = 'debit' then l.value else -l.value end) as diff,
                 row_number() over (order by e.entry_date, e.entry_id) as rn
            from erp_smartlife_journal_lines l
            join erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
           where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
             and e.posting_status is distinct from 'unposted'
             and ((e.entry_type = 'open_dailymove' and e.entry_date >= v_fy_start and e.entry_date < v_fy_end)
               or (e.entry_type is distinct from 'open_dailymove' and e.entry_date >= v_fy_start and e.entry_date < p_cutover))
           group by e.entry_id, e.entry_date, e.entry_type
          having sum(case when l.side = 'debit' then l.value else -l.value end) <> 0) x;

  select cutover_date into v_configured from acc_settings order by updated_at limit 1;
  select * into v_active from acc_opening_balances where reversed_at is null limit 1;
  select count(*) into v_before from acc_journal_entries e where e.status = 'Posted' and e.entry_date < p_cutover
    and not exists (select 1 from acc_opening_balances o where o.reversed_at is not null and (o.entry_id = e.id or o.reversal_entry_id = e.id));
  select count(*) into v_unsanctioned from acc_journal_entries where status = 'Posted' and entry_date >= p_cutover and source_type is null;
  select name into v_closed from acc_periods where is_closed and p_cutover between start_date and end_date order by start_date limit 1;

  if v_configured is distinct from p_cutover then v_blockers := v_blockers || 'CUTOVER_MISMATCH'::text; end if;
  if v_active.id is not null and v_active.cutover_date <> p_cutover then v_blockers := v_blockers || 'OPENING_ALREADY_POSTED'::text; end if;
  if v_openings = 0 then v_blockers := v_blockers || 'SOURCE_YEAR_NOT_OPENED'::text; end if;
  if v_unmapped + v_inactive + v_not_postable > 0 then v_blockers := v_blockers || 'OPENING_UNMAPPED_ACCOUNTS'::text; end if;
  if v_debit <> v_credit then v_blockers := v_blockers || 'OPENING_NOT_BALANCED'::text; end if;
  if v_debit = 0 and v_credit = 0 then v_blockers := v_blockers || 'NOTHING_TO_POST'::text; end if;
  if v_before > 0 then v_blockers := v_blockers || 'NATIVE_ENTRIES_BEFORE_CUTOVER'::text; end if;
  if v_unsanctioned > 0 then v_blockers := v_blockers || 'UNSANCTIONED_ENTRIES'::text; end if;
  if v_closed is not null then v_blockers := v_blockers || 'PERIOD_CLOSED'::text; end if;

  return jsonb_build_object(
    'cutover_date', p_cutover, 'balance_date', p_cutover - 1, 'fiscal_year_start', v_fy_start, 'configured_cutover_date', v_configured,
    'source', jsonb_build_object('year_opening_entries', v_openings, 'movement_entries', v_movement, 'unposted_left_out', v_unposted,
                                 'last_entry_date', v_last, 'last_synced_at', v_synced),
    'rows', v_rows,
    'totals', jsonb_build_object('debit', v_debit, 'credit', v_credit, 'expected_total', v_debit::text, 'difference', v_debit - v_credit, 'lines', v_lines, 'accounts', v_accounts,
                                 'unmapped', v_unmapped, 'inactive', v_inactive, 'not_postable', v_not_postable, 'without_type', v_untyped,
                                 'difference_below_one_halala', v_debit <> v_credit and abs(v_debit - v_credit) < 0.01),
    'uneven_source_entries', jsonb_build_object('count', v_uneven_count, 'entries', v_uneven),
    'balanced', v_debit = v_credit, 'fingerprint', v_fingerprint,
    'native', jsonb_build_object('entries_before_cutover', v_before, 'unsanctioned_entries', v_unsanctioned, 'closed_period', v_closed),
    'posted', case when v_active.id is null then null else jsonb_build_object('id', v_active.id, 'cutover_date', v_active.cutover_date,
                'entry_id', v_active.entry_id, 'total', v_active.total, 'line_count', v_active.line_count, 'posted_at', v_active.posted_at) end,
    'blockers', to_jsonb(v_blockers), 'can_post', coalesce(array_length(v_blockers, 1), 0) = 0 and v_active.id is null);
end $$;

-- Posts exactly one native journal entry dated the cutover date: one line per account with a non-zero balance.
-- p_expected_total is the preview's totals.debit the user confirmed; a different total now means the preview is stale.
-- p_rounding_account is used only when the balances differ by less than 0.01 (see the header); otherwise it is ignored.
drop function if exists acc_post_opening_balance(date, numeric, uuid);
create or replace function acc_post_opening_balance(p_cutover date, p_expected_total numeric, p_actor uuid default null, p_rounding_account uuid default null)
returns jsonb language plpgsql as $$
declare v_active acc_opening_balances%rowtype; v_prev jsonb; v_total numeric; v_id uuid := gen_random_uuid(); v_entry uuid; v_lines jsonb; v_count integer; v_number text;
        v_code text; v_diff numeric; v_round acc_chart_of_accounts%rowtype; v_rounding numeric := 0;
begin
  if p_cutover is null then raise exception 'ACC:CUTOVER_DATE_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_opening_balance'));
  select * into v_active from acc_opening_balances where reversed_at is null limit 1;
  if found then
    if v_active.cutover_date <> p_cutover then raise exception 'ACC:OPENING_ALREADY_POSTED'; end if;
    return jsonb_build_object('replayed', true, 'opening', to_jsonb(v_active)
      || jsonb_build_object('journal_number', (select journal_number from acc_journal_entries where id = v_active.entry_id)));
  end if;

  v_prev := acc_opening_balance_preview(p_cutover);
  v_diff := (v_prev->'totals'->>'difference')::numeric;
  foreach v_code in array array['CUTOVER_MISMATCH', 'SOURCE_YEAR_NOT_OPENED', 'OPENING_UNMAPPED_ACCOUNTS', 'OPENING_NOT_BALANCED', 'NOTHING_TO_POST',
                                'NATIVE_ENTRIES_BEFORE_CUTOVER', 'UNSANCTIONED_ENTRIES', 'PERIOD_CLOSED'] loop
    if v_prev->'blockers' ? v_code then
      continue when v_code = 'OPENING_NOT_BALANCED' and p_rounding_account is not null and abs(v_diff) < 0.01;
      raise exception 'ACC:%', v_code;
    end if;
  end loop;
  v_total := (v_prev->'totals'->>'debit')::numeric;
  if p_expected_total is null or p_expected_total <> v_total then raise exception 'ACC:STALE_PREVIEW'; end if;
  if v_diff <> 0 then
    select * into v_round from acc_chart_of_accounts where id = p_rounding_account;
    if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
    if not v_round.is_active then raise exception 'ACC:ACCOUNT_INACTIVE'; end if;
    if not v_round.is_postable then raise exception 'ACC:ACCOUNT_NOT_POSTABLE'; end if;
    v_rounding := -v_diff;   -- signed, debit positive: what the named account takes so the entry balances
  end if;

  select jsonb_agg(jsonb_build_object('account_id', r->>'native_account_id', 'debit', (r->>'own_debit')::numeric, 'credit', (r->>'own_credit')::numeric,
                                      'description', 'Opening balance ' || (r->>'account_number'))),
         count(*)
    into v_lines, v_count
    from jsonb_array_elements(v_prev->'rows') r
   where (r->>'own_balance')::numeric <> 0;
  if v_rounding <> 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_id', p_rounding_account, 'debit', greatest(v_rounding, 0), 'credit', greatest(-v_rounding, 0),
                 'description', 'Difference below one halala in the old ERP ledger, assigned by an administrator'));
  end if;

  v_entry := acc_post_journal_by_account(p_cutover,
    'Opening balances as of ' || (p_cutover - 1)::text || ' taken from the SmartLife ledger copy',
    'OPENING-' || p_cutover::text, 'opening_balance', v_id, v_lines, p_actor, null);
  insert into acc_opening_balances (id, cutover_date, entry_id, total, line_count, source_fingerprint, source_summary, posted_by, rounding_account_id, rounding_amount)
  values (v_id, p_cutover, v_entry, v_total, v_count, v_prev->>'fingerprint',
          jsonb_build_object('source', v_prev->'source', 'fiscal_year_start', v_prev->'fiscal_year_start', 'totals', v_prev->'totals',
                             'uneven_source_entries', v_prev->'uneven_source_entries'), p_actor,
          case when v_rounding <> 0 then p_rounding_account end, v_rounding)
  returning * into v_active;
  select journal_number into v_number from acc_journal_entries where id = v_entry;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('opening_balance', 'post', v_id::text, p_actor, jsonb_build_object('cutover_date', p_cutover, 'entry_id', v_entry, 'journal_number', v_number,
          'total', v_total, 'lines', v_count, 'fingerprint', v_prev->>'fingerprint',
          'rounding_account_id', case when v_rounding <> 0 then p_rounding_account end, 'rounding_amount', v_rounding));
  return jsonb_build_object('replayed', false, 'opening', to_jsonb(v_active) || jsonb_build_object('journal_number', v_number));
end $$;

-- The only way to undo an opening balance: a reversing entry on the same date, with a reason. A new one may then be posted.
create or replace function acc_reverse_opening_balance(p_reason text, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_active acc_opening_balances%rowtype; v_entry uuid; v_lines jsonb;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_opening_balance'));
  select * into v_active from acc_opening_balances where reversed_at is null limit 1 for update;
  if not found then raise exception 'ACC:OPENING_NOT_POSTED'; end if;
  select jsonb_agg(jsonb_build_object('account_id', l.account_id, 'debit', l.credit, 'credit', l.debit, 'description', 'Opening balance reversed'))
    into v_lines from acc_journal_lines l where l.entry_id = v_active.entry_id;
  v_entry := acc_post_journal_by_account(v_active.cutover_date, 'Reversal of opening balances of ' || v_active.cutover_date::text,
    'OPENING-' || v_active.cutover_date::text, 'opening_balance_reversal', v_active.id, v_lines, p_actor, v_active.entry_id);
  update acc_opening_balances set reversed_at = now(), reversed_by = p_actor, reversal_reason = trim(p_reason), reversal_entry_id = v_entry
   where id = v_active.id returning * into v_active;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('opening_balance', 'reverse', v_active.id::text, p_actor, jsonb_build_object('cutover_date', v_active.cutover_date, 'entry_id', v_active.entry_id,
          'reversal_entry_id', v_entry, 'reason', trim(p_reason)));
  return jsonb_build_object('opening', to_jsonb(v_active));
end $$;

-- ------------------------------------------------------------------ native trial balance
-- Posted native entries only. Opening = everything dated before p_from, plus an opening-balance entry (or its reversal)
-- dated p_from itself, so a statement that starts on the cutover date shows the balances brought forward as opening.
-- Movement = every other entry dated p_from..p_to. A row's figures include the accounts below it (parent_id); own_* is
-- the account itself. Totals add each account once, netted onto its own side.
create or replace function acc_native_trial_balance(p_from date, p_to date) returns jsonb language plpgsql stable as $$
declare v_rows jsonb; v_tot jsonb;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  with recursive own as (
    select l.account_id,
           sum(case when e.entry_date < p_from or (e.entry_date = p_from and coalesce(e.source_type, '') in ('opening_balance', 'opening_balance_reversal'))
                    then l.debit - l.credit else 0 end) as opening,
           sum(case when e.entry_date >= p_from and not (e.entry_date = p_from and coalesce(e.source_type, '') in ('opening_balance', 'opening_balance_reversal'))
                    then l.debit else 0 end) as debit,
           sum(case when e.entry_date >= p_from and not (e.entry_date = p_from and coalesce(e.source_type, '') in ('opening_balance', 'opening_balance_reversal'))
                    then l.credit else 0 end) as credit
      from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
     where e.status = 'Posted' and e.entry_date <= p_to
     group by l.account_id),
  tree as (
    select c.id as ancestor, c.id as descendant, 0 as depth, array[c.id] as path from acc_chart_of_accounts c
    union all
    select c.parent_id, t.descendant, t.depth + 1, t.path || c.parent_id
      from tree t join acc_chart_of_accounts c on c.id = t.ancestor
     where c.parent_id is not null and not (c.parent_id = any (t.path)) and t.depth < 30),
  rolled as (
    select t.ancestor as account_id, sum(o.opening) as opening, sum(o.debit) as debit, sum(o.credit) as credit
      from tree t join own o on o.account_id = t.descendant group by t.ancestor),
  lvl as (select descendant as account_id, max(depth) as level from tree group by descendant),
  shaped as (
    select c.id, c.account_code, c.name, c.name_ar, c.account_type, c.parent_id, c.is_postable, c.is_active, lv.level,
           coalesce(o.opening, 0) as own_opening, coalesce(o.debit, 0) as own_debit, coalesce(o.credit, 0) as own_credit,
           coalesce(r.opening, 0) as opening, coalesce(r.debit, 0) as debit, coalesce(r.credit, 0) as credit
      from acc_chart_of_accounts c
      join lvl lv on lv.account_id = c.id
      left join own o on o.account_id = c.id
      left join rolled r on r.account_id = c.id)
  select coalesce(jsonb_agg(jsonb_build_object(
           'account_id', id, 'account_code', account_code, 'name', name, 'name_ar', name_ar, 'account_type', account_type, 'parent_id', parent_id,
           'level', level, 'is_postable', is_postable, 'is_active', is_active,
           'opening_debit', greatest(opening, 0), 'opening_credit', greatest(-opening, 0), 'debit', debit, 'credit', credit,
           'closing_debit', greatest(opening + debit - credit, 0), 'closing_credit', greatest(-(opening + debit - credit), 0),
           'own_opening', own_opening, 'own_debit', own_debit, 'own_credit', own_credit, 'own_closing', own_opening + own_debit - own_credit)
           order by account_code collate "C") filter (where is_active or opening <> 0 or debit <> 0 or credit <> 0), '[]'::jsonb),
         jsonb_build_object(
           'opening_debit', coalesce(sum(greatest(own_opening, 0)), 0), 'opening_credit', coalesce(sum(greatest(-own_opening, 0)), 0),
           'debit', coalesce(sum(own_debit), 0), 'credit', coalesce(sum(own_credit), 0),
           'closing_debit', coalesce(sum(greatest(own_opening + own_debit - own_credit, 0)), 0),
           'closing_credit', coalesce(sum(greatest(-(own_opening + own_debit - own_credit), 0)), 0),
           'accounts_with_figures', count(*) filter (where own_opening <> 0 or own_debit <> 0 or own_credit <> 0))
    into v_rows, v_tot
    from shaped;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'rows', v_rows, 'totals', v_tot,
    'balanced', (v_tot->>'opening_debit')::numeric = (v_tot->>'opening_credit')::numeric
            and (v_tot->>'debit')::numeric = (v_tot->>'credit')::numeric
            and (v_tot->>'closing_debit')::numeric = (v_tot->>'closing_credit')::numeric,
    'entries', (select count(*) from acc_journal_entries where status = 'Posted' and entry_date <= p_to),
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1));
end $$;

-- ------------------------------------------------------------------ status overview
create or replace function acc_setup_status() returns jsonb language plpgsql stable as $$
declare v_settings record; v_active acc_opening_balances%rowtype; v_today_closed text; v_source jsonb;
begin
  select cutover_date, fiscal_year_start, native_invoice_issuing_enabled, native_bill_posting_enabled into v_settings
    from acc_settings order by updated_at limit 1;
  select * into v_active from acc_opening_balances where reversed_at is null limit 1;
  select name into v_today_closed from acc_periods where is_closed and current_date between start_date and end_date order by start_date limit 1;
  select jsonb_build_object(
           'accounts', (select count(*) from acc_source_chart()),
           'not_in_chart', (select count(*) from acc_source_chart() s where not exists (select 1 from acc_chart_of_accounts c where c.account_code = s.account_number)),
           'entries', count(*), 'unposted', count(*) filter (where posting_status = 'unposted'),
           'first_entry_date', min(entry_date), 'last_entry_date', max(entry_date), 'last_synced_at', max(last_synced_at),
           'year_openings', coalesce(jsonb_agg(entry_date order by entry_date) filter (where entry_type = 'open_dailymove' and posting_status is distinct from 'unposted'), '[]'::jsonb))
    into v_source
    from erp_smartlife_journal_entries where tenant_id = 'alfarooque' and source_system = 'smartlife';
  return jsonb_build_object(
    'chart', (select jsonb_build_object('accounts', count(*), 'imported', count(*) filter (where source_system is not null),
                'without_type', count(*) filter (where account_type is null), 'headings', count(*) filter (where not is_postable),
                'inactive', count(*) filter (where not is_active), 'edited_here', count(*) filter (where cardinality(local_edits) > 0),
                'last_import_at', max(imported_at)) from acc_chart_of_accounts),
    'posting_accounts', (select coalesce(jsonb_agg(jsonb_build_object('key', p.key, 'account_id', p.account_id, 'account_code', c.account_code, 'name', c.name,
                'name_ar', c.name_ar, 'account_type', c.account_type, 'is_active', c.is_active, 'is_postable', c.is_postable,
                'type_ok', acc_posting_type_ok(p.key, c.account_type)) order by p.key), '[]'::jsonb)
              from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id),
    'tax_codes', (select jsonb_build_object('total', count(*), 'active', count(*) filter (where is_active)) from acc_tax_codes),
    'periods', (select jsonb_build_object('total', count(*), 'closed', count(*) filter (where is_closed), 'first_day', min(start_date), 'last_day', max(end_date),
                'today_closed', v_today_closed,
                'cutover_period', (select name from acc_periods where v_settings.cutover_date between start_date and end_date order by start_date limit 1))
              from acc_periods),
    'cutover_date', v_settings.cutover_date,
    'fiscal_year_start', v_settings.fiscal_year_start,
    'opening_balance', case when v_active.id is null then null else jsonb_build_object('id', v_active.id, 'cutover_date', v_active.cutover_date,
                'entry_id', v_active.entry_id, 'journal_number', (select journal_number from acc_journal_entries where id = v_active.entry_id),
                'total', v_active.total, 'line_count', v_active.line_count, 'posted_at', v_active.posted_at) end,
    'opening_reversals', (select count(*) from acc_opening_balances where reversed_at is not null),
    'switches', jsonb_build_object('native_invoice_issuing_enabled', coalesce(v_settings.native_invoice_issuing_enabled, false),
                'native_bill_posting_enabled', coalesce(v_settings.native_bill_posting_enabled, false)),
    'native', (select jsonb_build_object('posted_entries', count(*) filter (where status = 'Posted'),
                'before_cutover', count(*) filter (where status = 'Posted' and v_settings.cutover_date is not null and entry_date < v_settings.cutover_date
                  and not exists (select 1 from acc_opening_balances o where o.reversed_at is not null and (o.entry_id = e.id or o.reversal_entry_id = e.id))),
                'unsanctioned', count(*) filter (where status = 'Posted' and source_type is null),
                'first_entry_date', min(entry_date) filter (where status = 'Posted'), 'last_entry_date', max(entry_date) filter (where status = 'Posted'))
              from acc_journal_entries e),
    'source', v_source);
end $$;

-- ------------------------------------------------------------------ access
-- Only the server (service role) may read these tables or call these functions.
do $$
declare r text; f text; t text;
begin
  foreach t in array array['acc_setup_audit', 'acc_opening_balances'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant select, insert, update on public.%I to service_role', t); end if;
  end loop;
  foreach f in array array[
    'acc_fiscal_year_start(date)', 'acc_certain_account_type(text)', 'acc_posting_type_ok(text,text)', 'acc_source_chart()',
    'acc_import_chart_from_source(uuid)', 'acc_update_account(uuid,jsonb,uuid)', 'acc_set_posting_account(text,uuid,uuid)',
    'acc_tax_code_usage(uuid)', 'acc_tax_codes_list()', 'acc_save_tax_code(jsonb,uuid)',
    'acc_create_fiscal_year_periods(integer,uuid)', 'acc_close_period(uuid,text,uuid)', 'acc_reopen_period(uuid,text,uuid)',
    'acc_assert_period_open(date)', 'acc_post_journal(date,text,text,text,uuid,jsonb,uuid,uuid)',
    'acc_post_journal_by_account(date,text,text,text,uuid,jsonb,uuid,uuid)', 'acc_set_cutover_date(date,text,uuid)',
    'acc_opening_balance_preview(date)', 'acc_post_opening_balance(date,numeric,uuid,uuid)', 'acc_reverse_opening_balance(text,uuid)',
    'acc_native_trial_balance(date,date)', 'acc_setup_status()'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

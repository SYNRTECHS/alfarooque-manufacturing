-- Accounting v21: setup suggestions — evidence laid out for the accountant's decisions. Nothing here decides.
--
-- Additive and re-runnable. Run after v18 (accounting setup). Nothing in the ledger copy (erp_smartlife_*) is written.
-- No function in this file changes an account type, a posting account, the cutover date or a journal unless a person
-- calls it for that purpose; the reading functions are declared STABLE and write nothing.
--
-- What it adds
--   acc_source_chart_meta          what the old ERP (SmartLife) itself states about each account: its section
--                                  ("Assets", "Liabilities", …), its parent and its normal side. The synchronized
--                                  account list does not carry these, so they are loaded once, explicitly, by an
--                                  administrator (acc_load_source_chart_meta). Evidence only: no balance, no report and
--                                  no posting reads this table, and the chart import (v18) is not changed by it.
--   acc_source_type_candidates     the account types a SmartLife section can mean here. One type for every section
--                                  except "Liabilities", which SmartLife also uses for equity.
--   acc_account_type_suggestions   for every account without a type: a suggested type, its basis in words and a
--                                  confidence, or "no evidence". Read-only.
--   acc_apply_account_types        the accountant's decision, one account or many: writes the chosen type and one audit
--                                  row per account that records the suggestion, its basis and whether it was accepted or
--                                  overruled. Only accounts that have no type yet (a type is changed in the chart).
--   acc_accept_certain_types       accepts every 'certain' suggestion under one heading. Audited per account.
--   acc_posting_account_recommendations   per posting key: the accounts SmartLife's own documents used on that side,
--                                  grouped by heading, with ledger balance and line counts; one account is recommended
--                                  only when the evidence leaves exactly one. Read-only.
--   acc_posting_heading_accounts   every postable account below one heading with its balance and line counts. Read-only.
--   acc_create_account             a new account, only when a person asks for it (for example a dedicated control
--                                  account under a heading). Audited. Nothing in this file calls it.
--   acc_set_opening_rounding_account   records which account takes the opening balance's rounding residual
--                                  (acc_settings.opening_rounding_account_id). The posting function of v18 is not
--                                  changed: the account is still named when the opening balance is posted.
--   acc_setup_decisions            the business decisions that are still open, with the figures each needs, computed
--                                  from the data for a given cutover date. Read-only.
--
-- Rules (single definition; the app only displays them)
--   Suggested type, first rule that applies:
--     1. the nearest account above that has a type was typed by a person here ('account_type' in its local_edits):
--        that type, 'certain' — unless SmartLife's own section for this account cannot mean that type, then 'review'.
--     2. SmartLife states a section for the account: the type that section means, 'certain'; for "Liabilities" the
--        suggestion is Liability with Equity as the alternative, 'review'.
--     3. the nearest typed account above was not typed by a person: that type, 'review'.
--     4. number structure, only as far as the data shows it without exception: when every account whose number starts
--        with the same digit and that SmartLife does classify is in one single section, that section's type, 'review'.
--     5. otherwise nothing is suggested ('no_evidence').
--   'certain' therefore means: SmartLife itself states it, or a person's decision on an account above covers it.
--   Posting-account evidence: the posted entries of the ledger copy, by SmartLife's own entry type and side —
--     sales / output_vat: credit lines of 'sales' entries; receivables: their debit lines;
--     purchases / input_vat / inventory: debit lines of 'purchases' entries; payables: their credit lines;
--     cash / bank: debit lines of 'catch_receipt' entries.
--     Only active, postable accounts whose type fits the key (or is not set yet) count. An account is recommended only
--     when it is the single such account, every account in the evidence has a type, it is not mapped to another key and
--     no other unmapped key would get the same account. Otherwise none is recommended and the reason is stated.
--   Rounding residual: with p = acc_opening_balance_preview(date) (v18, the single definition of the balances carried),
--     difference_as_stored = Σ own balance; residual_rounded = Σ round(own balance, 2). Debit positive.
--
-- Rollback
--   drop function if exists acc_setup_decisions(date), acc_set_opening_rounding_account(uuid,uuid), acc_create_account(jsonb,uuid),
--     acc_posting_heading_accounts(uuid), acc_posting_account_recommendations(), acc_accept_certain_types(uuid,uuid),
--     acc_apply_account_types(jsonb,uuid,text), acc_account_type_suggestions(), acc_load_source_chart_meta(jsonb,uuid),
--     acc_source_type_candidates(text);
--   drop table if exists acc_source_chart_meta;
--   alter table acc_settings drop column if exists opening_rounding_account_id;
--   Types that were accepted stay on the accounts (each is in acc_setup_audit with its previous state: no type).

begin;

-- ------------------------------------------------------------------ structure
create table if not exists acc_source_chart_meta (
  source_system     text not null default 'smartlife',
  account_number    text not null,
  source_account_id text,
  source_parent_id  text,
  source_type_name  text,
  source_nature     text check (source_nature is null or source_nature in ('debit', 'credit')),
  loaded_at         timestamptz not null default now(),
  loaded_by         uuid,
  primary key (source_system, account_number)
);
comment on table acc_source_chart_meta is 'What the old ERP states about each account (section, parent, normal side). Evidence for type suggestions only; nothing in the books reads it.';
alter table acc_source_chart_meta enable row level security;

alter table acc_settings add column if not exists opening_rounding_account_id uuid references acc_chart_of_accounts(id);
comment on column acc_settings.opening_rounding_account_id is 'The account the accountant chose for the opening balance''s rounding residual. Recorded only; it is named again when the opening balance is posted.';

-- ------------------------------------------------------------------ helpers
-- The account types a SmartLife section can mean here; the first is the one suggested. Null when the text is not one of
-- SmartLife's six sections. Agrees with acc_certain_account_type (v18) wherever that returns a type.
create or replace function acc_source_type_candidates(p_source_type text) returns text[] language sql immutable as $$
  select case lower(trim(coalesce(p_source_type, '')))
    when 'assets' then array['Asset'] when 'cost of goods sold' then array['Expense'] when 'expenses' then array['Expense']
    when 'net sales' then array['Revenue'] when 'income' then array['Revenue']
    when 'liabilities' then array['Liability', 'Equity'] else null end;
$$;

-- ------------------------------------------------------------------ SmartLife's own chart metadata
-- p_rows: [{account_number, source_account_id?, source_parent_id?, source_type_name?, source_nature?}]. Adds and updates;
-- never deletes. A row whose section is not one of SmartLife's six is refused, so nothing unrecognised is stored.
create or replace function acc_load_source_chart_meta(p_rows jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_received integer; v_new integer; v_changed integer; v_result jsonb;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'ACC:SOURCE_META_INVALID'; end if;
  v_received := jsonb_array_length(p_rows);
  if v_received = 0 or v_received > 5000 then raise exception 'ACC:SOURCE_META_INVALID'; end if;
  if exists (select 1 from jsonb_array_elements(p_rows) r
              where jsonb_typeof(r) <> 'object' or coalesce(trim(r->>'account_number'), '') = '' or length(r->>'account_number') > 40
                 or (nullif(trim(r->>'source_type_name'), '') is not null and acc_source_type_candidates(r->>'source_type_name') is null)
                 or (nullif(r->>'source_nature', '') is not null and r->>'source_nature' not in ('debit', 'credit'))) then
    raise exception 'ACC:SOURCE_META_INVALID';
  end if;
  if (select count(distinct trim(r->>'account_number')) from jsonb_array_elements(p_rows) r) <> v_received then raise exception 'ACC:SOURCE_META_DUPLICATE'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_account_types'));

  with incoming as (
    select trim(r->>'account_number') as num, nullif(trim(r->>'source_account_id'), '') as sid, nullif(nullif(trim(r->>'source_parent_id'), ''), '0') as pid,
           nullif(trim(r->>'source_type_name'), '') as typ, nullif(r->>'source_nature', '') as nat
      from jsonb_array_elements(p_rows) r),
  old as (select m.account_number as num, m.source_account_id as sid, m.source_parent_id as pid, m.source_type_name as typ, m.source_nature as nat
            from acc_source_chart_meta m where m.source_system = 'smartlife'),
  put as (
    insert into acc_source_chart_meta (source_system, account_number, source_account_id, source_parent_id, source_type_name, source_nature, loaded_at, loaded_by)
    select 'smartlife', i.num, i.sid, i.pid, i.typ, i.nat, now(), p_actor
      from incoming i left join old o on o.num = i.num
     where o.num is null or (o.sid, o.pid, o.typ, o.nat) is distinct from (i.sid, i.pid, i.typ, i.nat)
    on conflict (source_system, account_number) do update
      set source_account_id = excluded.source_account_id, source_parent_id = excluded.source_parent_id,
          source_type_name = excluded.source_type_name, source_nature = excluded.source_nature, loaded_at = now(), loaded_by = excluded.loaded_by
    returning account_number)
  select count(*) filter (where o.num is null), count(*) filter (where o.num is not null)
    into v_new, v_changed
    from put p left join old o on o.num = p.account_number;

  v_result := jsonb_build_object(
    'received', v_received, 'added', v_new, 'updated', v_changed, 'unchanged', v_received - v_new - v_changed,
    'stored', (select count(*) from acc_source_chart_meta where source_system = 'smartlife'),
    'in_chart', (select count(*) from acc_source_chart_meta m where m.source_system = 'smartlife'
                  and exists (select 1 from acc_chart_of_accounts c where c.source_system = 'smartlife' and c.source_account_number = m.account_number)),
    'chart_accounts_without_metadata', (select count(*) from acc_chart_of_accounts c where c.source_system = 'smartlife'
                  and not exists (select 1 from acc_source_chart_meta m where m.source_system = 'smartlife' and m.account_number = c.source_account_number)));
  if v_new + v_changed > 0 then
    insert into acc_setup_audit (area, action, actor, detail) values ('chart', 'load_source_metadata', p_actor, v_result);
  end if;
  return v_result;
end $$;

-- ------------------------------------------------------------------ account type suggestions
-- Read-only. One row per account that has no type, in account-number order, and the progress figures.
create or replace function acc_account_type_suggestions() returns jsonb language plpgsql stable as $$
declare v_rows jsonb; v_groups jsonb; v_counts jsonb;
begin
  with recursive
  src as (   -- what SmartLife itself states for the account
    select c.id, coalesce(nullif(trim(m.source_type_name), ''), nullif(trim(c.source_account_type), '')) as stated, m.source_nature as nature
      from acc_chart_of_accounts c
      left join acc_source_chart_meta m on m.source_system = 'smartlife' and c.source_system = 'smartlife' and m.account_number = c.source_account_number),
  digit as (   -- number structure, only where SmartLife's own sections show no exception for that leading digit
    select left(c.account_code, 1) as d, min(s.stated) as stated, count(*) as n
      from acc_chart_of_accounts c join src s on s.id = c.id
     where acc_source_type_candidates(s.stated) is not null
     group by 1 having count(distinct lower(trim(s.stated))) = 1),
  tree as (   -- top-level account and depth of every account
    select c.id, c.id as root_id, 0 as level, array[c.id] as path from acc_chart_of_accounts c where c.parent_id is null
    union all
    select c.id, t.root_id, t.level + 1, t.path || c.id
      from acc_chart_of_accounts c join tree t on c.parent_id = t.id
     where not (c.id = any (t.path)) and t.level < 30),
  walk as (   -- upwards from every untyped account, through untyped accounts only
    select c.id as account_id, c.parent_id as anc, 1 as depth, array[c.id] as path
      from acc_chart_of_accounts c where c.account_type is null and c.parent_id is not null
    union all
    select w.account_id, p.parent_id, w.depth + 1, w.path || p.id
      from walk w join acc_chart_of_accounts p on p.id = w.anc
     where p.account_type is null and p.parent_id is not null and not (p.id = any (w.path)) and w.depth < 30),
  nearest as (   -- the nearest account above that has a type
    select w.account_id, p.account_code as anc_code, p.account_type as anc_type, ('account_type' = any (p.local_edits)) as by_person
      from walk w join acc_chart_of_accounts p on p.id = w.anc where p.account_type is not null),
  shaped as (
    select c.id, c.account_code, c.name, c.name_ar, c.parent_id, c.is_postable, c.is_active, t.root_id, coalesce(t.level, 0) as level,
           s.stated, s.nature, acc_source_type_candidates(s.stated) as cand,
           n.anc_code, n.anc_type, coalesce(n.by_person, false) as by_person,
           d.stated as digit_stated, d.n as digit_n, left(c.account_code, 1) as digit
      from acc_chart_of_accounts c
      join src s on s.id = c.id
      left join tree t on t.id = c.id
      left join nearest n on n.account_id = c.id
      left join digit d on d.d = left(c.account_code, 1)
     where c.account_type is null),
  ruled as (
    select sh.*,
           case when by_person and (cand is null or anc_type = any (cand)) then 'ancestor_typed_by_person'
                when by_person then 'ancestor_conflicts_with_source'
                when cand is not null and cardinality(cand) = 1 then 'source_states_type'
                when cand is not null then 'source_states_liabilities'
                when anc_type is not null then 'ancestor_typed'
                when digit_stated is not null then 'number_structure'
                else 'no_evidence' end as basis
      from shaped sh),
  decided as (
    select r.*,
           case basis when 'ancestor_typed_by_person' then anc_type when 'ancestor_conflicts_with_source' then anc_type
                      when 'source_states_type' then cand[1] when 'source_states_liabilities' then cand[1]
                      when 'ancestor_typed' then anc_type
                      when 'number_structure' then (acc_source_type_candidates(digit_stated))[1] end as suggested,
           case basis when 'ancestor_typed_by_person' then 'certain' when 'source_states_type' then 'certain'
                      when 'no_evidence' then null else 'review' end as confidence,
           case basis when 'source_states_liabilities' then cand[2:]
                      when 'ancestor_conflicts_with_source' then cand
                      when 'number_structure' then (acc_source_type_candidates(digit_stated))[2:]
                      else '{}'::text[] end as alternatives,
           case basis
             when 'ancestor_typed_by_person' then format('Account %s above it was given the type %s by a person here.', anc_code, anc_type)
             when 'ancestor_conflicts_with_source' then format('Account %s above it was given the type %s by a person here, but SmartLife files this account under "%s".', anc_code, anc_type, stated)
             when 'source_states_type' then format('SmartLife files this account under "%s", which is %s here.', stated, cand[1])
             when 'source_states_liabilities' then 'SmartLife files this account under "Liabilities". SmartLife has no separate equity section, so this is a liability or equity: the accountant decides.'
             when 'ancestor_typed' then format('Account %s above it has the type %s (not set by a person here).', anc_code, anc_type)
             when 'number_structure' then format('SmartLife states no section for this account. All %s accounts whose number starts with %s and that SmartLife does classify are under "%s".', digit_n, digit, digit_stated)
             else 'No evidence: SmartLife states no section for this account, no account above it has a type, and the numbering shows nothing consistent.' end as basis_text
      from ruled r)
  select coalesce(jsonb_agg(jsonb_build_object(
           'account_id', id, 'account_code', account_code, 'name', name, 'name_ar', name_ar, 'parent_id', parent_id, 'root_id', root_id, 'level', level,
           'is_postable', is_postable, 'is_active', is_active, 'source_section', stated, 'source_nature', nature,
           'suggested_type', suggested, 'alternatives', to_jsonb(alternatives), 'confidence', confidence, 'basis', basis, 'basis_text', basis_text,
           'ancestor_code', anc_code, 'ancestor_type', anc_type, 'digit', digit, 'digit_accounts', digit_n, 'digit_section', digit_stated)
           order by account_code collate "C"), '[]'::jsonb),
         jsonb_build_object('untyped', count(*), 'certain', count(*) filter (where confidence = 'certain'),
           'review', count(*) filter (where confidence = 'review'), 'no_evidence', count(*) filter (where confidence is null)),
         coalesce((select jsonb_agg(g.obj order by g.code collate "C") from (
            select max(rc.account_code) as code, jsonb_build_object('root_id', dd.root_id, 'account_code', max(rc.account_code), 'name', max(rc.name), 'name_ar', max(rc.name_ar),
                     'account_type', max(rc.account_type), 'untyped', count(*), 'certain', count(*) filter (where dd.confidence = 'certain'),
                     'review', count(*) filter (where dd.confidence = 'review'), 'no_evidence', count(*) filter (where dd.confidence is null)) as obj
              from decided dd join acc_chart_of_accounts rc on rc.id = dd.root_id group by dd.root_id) g), '[]'::jsonb)
    into v_rows, v_counts, v_groups
    from decided;

  return jsonb_build_object(
    'rows', v_rows, 'groups', v_groups,
    'summary', v_counts || jsonb_build_object(
      'accounts', (select count(*) from acc_chart_of_accounts),
      'typed', (select count(*) from acc_chart_of_accounts where account_type is not null),
      'source_metadata_rows', (select count(*) from acc_source_chart_meta where source_system = 'smartlife'),
      'source_metadata_loaded_at', (select max(loaded_at) from acc_source_chart_meta where source_system = 'smartlife'),
      'accounts_with_source_section', (select count(*) from acc_chart_of_accounts c
          left join acc_source_chart_meta m on m.source_system = 'smartlife' and c.source_system = 'smartlife' and m.account_number = c.source_account_number
         where acc_source_type_candidates(coalesce(nullif(trim(m.source_type_name), ''), nullif(trim(c.source_account_type), ''))) is not null)));
end $$;

-- The accountant's decision. p_items: [{account_id, account_type}]. Every account must still be without a type. The
-- suggestion each account had at that moment is recorded with the decision: accepted when the chosen type is the one
-- suggested, overruled when it is another, set_without_suggestion when there was no evidence. All or nothing.
create or replace function acc_apply_account_types(p_items jsonb, p_actor uuid default null, p_batch text default null) returns jsonb language plpgsql as $$
declare v_by_id jsonb; v_item jsonb; v_id uuid; v_type text; v_acc acc_chart_of_accounts%rowtype; v_sug jsonb; v_action text;
        v_accepted integer := 0; v_overruled integer := 0; v_plain integer := 0;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 or jsonb_array_length(p_items) > 5000 then
    raise exception 'ACC:INVALID_PATCH';
  end if;
  perform pg_advisory_xact_lock(hashtext('acc_account_types'));
  -- The suggestions as they stand before anything in this call changes.
  select coalesce(jsonb_object_agg(r->>'account_id', r), '{}'::jsonb) into v_by_id from jsonb_array_elements(acc_account_type_suggestions()->'rows') r;

  for v_item in select value from jsonb_array_elements(p_items) loop
    if jsonb_typeof(v_item) <> 'object' or coalesce(v_item->>'account_id', '') !~ '^[0-9a-fA-F-]{36}$' then raise exception 'ACC:INVALID_PATCH'; end if;
    v_id := (v_item->>'account_id')::uuid;
    v_type := v_item->>'account_type';
    if v_type is null or v_type not in ('Asset', 'Liability', 'Equity', 'Revenue', 'Expense') then raise exception 'ACC:INVALID_ACCOUNT_TYPE'; end if;
    select * into v_acc from acc_chart_of_accounts where id = v_id for update;
    if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
    if v_acc.account_type is not null then raise exception 'ACC:ACCOUNT_ALREADY_TYPED' using detail = 'Account ' || v_acc.account_code || ' already has a type.'; end if;
    v_sug := v_by_id->(v_id::text);
    v_action := case when v_sug is null or v_sug->>'suggested_type' is null then 'set_type_without_suggestion'
                     when v_sug->>'suggested_type' = v_type then 'accept_type_suggestion' else 'overrule_type_suggestion' end;
    update acc_chart_of_accounts
       set account_type = v_type, updated_at = now(),
           local_edits = case when 'account_type' = any (local_edits) then local_edits else local_edits || 'account_type'::text end
     where id = v_id;
    insert into acc_setup_audit (area, action, ref, actor, detail)
    values ('chart', v_action, v_id::text, p_actor, jsonb_build_object(
      'account_code', v_acc.account_code, 'chosen_type', v_type, 'suggested_type', v_sug->'suggested_type', 'alternatives', v_sug->'alternatives',
      'confidence', v_sug->'confidence', 'basis', v_sug->'basis', 'basis_text', v_sug->'basis_text', 'source_section', v_sug->'source_section', 'batch', p_batch));
    if v_action = 'accept_type_suggestion' then v_accepted := v_accepted + 1;
    elsif v_action = 'overrule_type_suggestion' then v_overruled := v_overruled + 1;
    else v_plain := v_plain + 1; end if;
  end loop;
  return jsonb_build_object('applied', v_accepted + v_overruled + v_plain, 'accepted', v_accepted, 'overruled', v_overruled, 'set_without_suggestion', v_plain,
    'without_type', (select count(*) from acc_chart_of_accounts where account_type is null));
end $$;

-- Accepts every suggestion that is 'certain' right now on the heading itself and on every account below it.
-- Suggestions marked 'review' and accounts without evidence are left as they are.
create or replace function acc_accept_certain_types(p_heading uuid, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_head acc_chart_of_accounts%rowtype; v_items jsonb; v_left integer;
begin
  select * into v_head from acc_chart_of_accounts where id = p_heading;
  if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_account_types'));
  with recursive below as (
    select p_heading as id, array[p_heading] as path
    union all
    select c.id, b.path || c.id from acc_chart_of_accounts c join below b on c.parent_id = b.id where not (c.id = any (b.path)) and cardinality(b.path) < 30)
  select jsonb_agg(jsonb_build_object('account_id', r->>'account_id', 'account_type', r->>'suggested_type')) filter (where r->>'confidence' = 'certain'),
         count(*) filter (where r->>'confidence' is distinct from 'certain')
    into v_items, v_left
    from jsonb_array_elements(acc_account_type_suggestions()->'rows') r
   where (r->>'account_id')::uuid in (select id from below);
  if v_items is null then
    return jsonb_build_object('applied', 0, 'accepted', 0, 'overruled', 0, 'set_without_suggestion', 0, 'left_for_review', coalesce(v_left, 0),
      'heading', v_head.account_code, 'without_type', (select count(*) from acc_chart_of_accounts where account_type is null));
  end if;
  return acc_apply_account_types(v_items, p_actor, 'certain_under:' || v_head.account_code)
         || jsonb_build_object('left_for_review', coalesce(v_left, 0), 'heading', v_head.account_code);
end $$;

-- ------------------------------------------------------------------ posting-account evidence
-- Read-only. See the header for the evidence each key uses and for when one account is recommended.
create or replace function acc_posting_account_recommendations() returns jsonb language plpgsql stable as $$
declare v_cutover date; v_last date; v_date date; v_bal jsonb := '{}'::jsonb; v_keys jsonb;
begin
  select cutover_date into v_cutover from acc_settings order by updated_at limit 1;
  select max(entry_date) into v_last from erp_smartlife_journal_entries where tenant_id = 'alfarooque' and source_system = 'smartlife';
  v_date := coalesce(v_cutover, v_last + 1);
  if v_date is not null then
    select coalesce(jsonb_object_agg(r->>'account_number', r->'own_balance'), '{}'::jsonb) into v_bal
      from jsonb_array_elements(acc_opening_balance_preview(v_date)->'rows') r;
  end if;

  with spec (ord, key, doc, side) as (values
    (1, 'sales', 'sales', 'credit'), (2, 'output_vat', 'sales', 'credit'), (3, 'receivables', 'sales', 'debit'),
    (4, 'purchases', 'purchases', 'debit'), (5, 'input_vat', 'purchases', 'debit'), (6, 'payables', 'purchases', 'credit'),
    (7, 'inventory', 'purchases', 'debit'), (8, 'cash', 'catch_receipt', 'debit'), (9, 'bank', 'catch_receipt', 'debit')),
  lines as (   -- posted lines of the ledger copy per account, entry type and side
    select l.account_number as num, e.entry_type, l.side, count(*) as n
      from erp_smartlife_journal_lines l
      join erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and e.posting_status is distinct from 'unposted'
     group by 1, 2, 3),
  total as (select num, sum(n) as n from lines group by 1),
  docs as (
    select e.entry_type, count(*) as n from erp_smartlife_journal_entries e
     where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.posting_status is distinct from 'unposted' group by 1),
  ev as (   -- accounts the evidence points at and that could be chosen for the key
    select s.key, c.id, c.account_code, c.name, c.name_ar, c.account_type, c.parent_id, sum(li.n) as role_lines
      from spec s
      join lines li on li.entry_type = s.doc and li.side = s.side
      join acc_chart_of_accounts c on c.account_code = li.num
     where c.is_active and c.is_postable and (c.account_type is null or acc_posting_type_ok(s.key, c.account_type))
     group by s.key, c.id, c.account_code, c.name, c.name_ar, c.account_type, c.parent_id),
  ev_count as (
    select key, count(*) as accounts, count(*) filter (where account_type is null) as untyped, count(distinct parent_id) as headings,
           sum(role_lines) as role_lines, (array_agg(id order by account_code))[1] as first_id, (array_agg(parent_id order by account_code))[1] as first_parent
      from ev group by key),
  sole as (   -- the single account the evidence leaves for a key that is not mapped yet
    select ec.key, ec.first_id as id
      from ev_count ec
     where ec.accounts = 1 and ec.untyped = 0 and not exists (select 1 from acc_posting_accounts pa where pa.key = ec.key)),
  verdict as (
    select s.ord, s.key, s.doc, s.side, ec.accounts, ec.untyped, ec.headings, ec.role_lines, ec.first_parent,
           so.id as sole_id,
           (select pa.account_id from acc_posting_accounts pa where pa.key = s.key) as mapped_id,
           (select string_agg(pa.key, ',' order by pa.key) from acc_posting_accounts pa
             where pa.account_id = so.id and pa.key <> s.key
               and not (s.key in ('input_vat', 'output_vat') and pa.key in ('input_vat', 'output_vat'))) as mapped_elsewhere,
           (select string_agg(o.key, ',' order by o.key) from sole o
             where o.id = so.id and o.key <> s.key
               and not (s.key in ('input_vat', 'output_vat') and o.key in ('input_vat', 'output_vat'))) as shared_with
      from spec s left join ev_count ec on ec.key = s.key left join sole so on so.key = s.key),
  reasoned as (
    select v.*,
           case when v.mapped_id is not null then 'already_mapped'
                when coalesce(v.accounts, 0) = 0 then 'no_evidence'
                when v.untyped > 0 then 'types_missing'
                when v.accounts > 1 then 'several_accounts'
                when v.mapped_elsewhere is not null then 'account_mapped_to_other_key'
                when v.shared_with is not null then 'same_account_for_other_key'
                else 'sole_account' end as reason
      from verdict v)
  select jsonb_agg(jsonb_build_object(
           'key', r.key, 'evidence_entry_type', r.doc, 'evidence_side', r.side,
           'evidence_entries', coalesce((select d.n from docs d where d.entry_type = r.doc), 0),
           'evidence_lines', coalesce(r.role_lines, 0), 'evidence_accounts', coalesce(r.accounts, 0), 'evidence_accounts_without_type', coalesce(r.untyped, 0),
           'evidence_headings', coalesce(r.headings, 0),
           'valid_candidates', (select count(*) from acc_chart_of_accounts c where c.is_active and c.is_postable and acc_posting_type_ok(r.key, c.account_type)),
           'postable_without_type', (select count(*) from acc_chart_of_accounts c where c.is_active and c.is_postable and c.account_type is null),
           'mapped_account_id', r.mapped_id,
           'reason', r.reason, 'other_keys', coalesce(r.mapped_elsewhere, r.shared_with),
           'recommended_account_id', case when r.reason = 'sole_account' then r.sole_id end,
           'groups', coalesce((
              select jsonb_agg(g.obj order by g.lines desc, g.code collate "C") from (
                select coalesce(max(h.account_code), '') as code, sum(e.role_lines) as lines,
                       jsonb_build_object(
                         'heading', case when e.parent_id is null then null else jsonb_build_object('id', e.parent_id, 'account_code', max(h.account_code), 'name', max(h.name),
                                      'name_ar', max(h.name_ar), 'is_postable', bool_or(h.is_postable), 'account_type', max(h.account_type)) end,
                         'evidence_lines', sum(e.role_lines), 'evidence_accounts', count(*),
                         'postable_children', (select count(*) from acc_chart_of_accounts k where k.parent_id = e.parent_id and k.is_active and k.is_postable),
                         'accounts', jsonb_agg(jsonb_build_object('id', e.id, 'account_code', e.account_code, 'name', e.name, 'name_ar', e.name_ar,
                                       'account_type', e.account_type, 'evidence_lines', e.role_lines,
                                       'ledger_lines', coalesce((select t.n from total t where t.num = e.account_code), 0),
                                       'balance', v_bal->e.account_code,
                                       'mapped_keys', (select coalesce(jsonb_agg(pa.key order by pa.key), '[]'::jsonb) from acc_posting_accounts pa where pa.account_id = e.id))
                                     order by e.role_lines desc, e.account_code collate "C")) as obj
                  from ev e left join acc_chart_of_accounts h on h.id = e.parent_id
                 where e.key = r.key group by e.parent_id) g), '[]'::jsonb))
           order by r.ord)
    into v_keys
    from reasoned r;

  return jsonb_build_object('balance_date', v_date - 1, 'balance_for_cutover', v_date, 'cutover_date', v_cutover, 'last_entry_date', v_last, 'keys', coalesce(v_keys, '[]'::jsonb));
end $$;

-- Read-only. Every active, postable account below one heading (at any depth), with what the ledger copy holds for it.
create or replace function acc_posting_heading_accounts(p_heading uuid) returns jsonb language plpgsql stable as $$
declare v_head acc_chart_of_accounts%rowtype; v_cutover date; v_last date; v_date date; v_bal jsonb := '{}'::jsonb; v_rows jsonb;
begin
  select * into v_head from acc_chart_of_accounts where id = p_heading;
  if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
  select cutover_date into v_cutover from acc_settings order by updated_at limit 1;
  select max(entry_date) into v_last from erp_smartlife_journal_entries where tenant_id = 'alfarooque' and source_system = 'smartlife';
  v_date := coalesce(v_cutover, v_last + 1);
  if v_date is not null then
    select coalesce(jsonb_object_agg(r->>'account_number', r->'own_balance'), '{}'::jsonb) into v_bal
      from jsonb_array_elements(acc_opening_balance_preview(v_date)->'rows') r;
  end if;
  with recursive below as (
    select c.id, array[p_heading, c.id] as path from acc_chart_of_accounts c where c.parent_id = p_heading
    union all
    select c.id, b.path || c.id from acc_chart_of_accounts c join below b on c.parent_id = b.id where not (c.id = any (b.path)) and cardinality(b.path) < 30),
  total as (
    select l.account_number as num, count(*) as n
      from erp_smartlife_journal_lines l
      join erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and e.posting_status is distinct from 'unposted'
     group by 1)
  select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'account_code', c.account_code, 'name', c.name, 'name_ar', c.name_ar, 'account_type', c.account_type,
           'parent_id', c.parent_id, 'ledger_lines', coalesce(t.n, 0), 'balance', v_bal->c.account_code,
           'mapped_keys', (select coalesce(jsonb_agg(pa.key order by pa.key), '[]'::jsonb) from acc_posting_accounts pa where pa.account_id = c.id))
           order by c.account_code collate "C"), '[]'::jsonb)
    into v_rows
    from below b join acc_chart_of_accounts c on c.id = b.id left join total t on t.num = c.account_code
   where c.is_active and c.is_postable;
  return jsonb_build_object('heading', jsonb_build_object('id', v_head.id, 'account_code', v_head.account_code, 'name', v_head.name, 'name_ar', v_head.name_ar,
           'account_type', v_head.account_type, 'is_postable', v_head.is_postable),
    'balance_date', v_date - 1, 'accounts', v_rows);
end $$;

-- A new account, created because a person asked for it. p_payload: {account_code, name, name_ar?, parent_id?, account_type?}.
-- Without account_type the account takes its parent's type (which may be none yet).
create or replace function acc_create_account(p_payload jsonb, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_code text; v_name text; v_name_ar text; v_type text; v_parent acc_chart_of_accounts%rowtype; v_new acc_chart_of_accounts%rowtype;
begin
  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then raise exception 'ACC:INVALID_PATCH'; end if;
  v_code := nullif(trim(p_payload->>'account_code'), '');
  v_name := nullif(trim(p_payload->>'name'), '');
  v_name_ar := nullif(trim(p_payload->>'name_ar'), '');
  v_type := nullif(trim(p_payload->>'account_type'), '');
  if v_code is null or length(v_code) > 40 or v_code !~ '^[0-9A-Za-z][0-9A-Za-z.-]*$' then raise exception 'ACC:ACCOUNT_CODE_INVALID'; end if;
  if v_name is null then raise exception 'ACC:ACCOUNT_NAME_REQUIRED'; end if;
  if length(v_name) > 200 or length(coalesce(v_name_ar, '')) > 200 then raise exception 'ACC:ACCOUNT_NAME_TOO_LONG'; end if;
  if v_type is not null and v_type not in ('Asset', 'Liability', 'Equity', 'Revenue', 'Expense') then raise exception 'ACC:INVALID_ACCOUNT_TYPE'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_chart_import'));
  if exists (select 1 from acc_chart_of_accounts where account_code = v_code) then raise exception 'ACC:ACCOUNT_CODE_EXISTS'; end if;
  if nullif(p_payload->>'parent_id', '') is not null then
    if p_payload->>'parent_id' !~ '^[0-9a-fA-F-]{36}$' then raise exception 'ACC:PARENT_NOT_FOUND'; end if;
    select * into v_parent from acc_chart_of_accounts where id = (p_payload->>'parent_id')::uuid;
    if not found then raise exception 'ACC:PARENT_NOT_FOUND'; end if;
    if not v_parent.is_active then raise exception 'ACC:ACCOUNT_INACTIVE'; end if;
  end if;
  v_type := coalesce(v_type, v_parent.account_type);
  insert into acc_chart_of_accounts (account_code, name, name_ar, account_type, parent_id, is_postable, is_active, local_edits)
  values (v_code, v_name, v_name_ar, v_type, v_parent.id, true, true,
          case when v_type is null then '{}'::text[] else array['account_type'] end)
  returning * into v_new;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('chart', 'create', v_new.id::text, p_actor, jsonb_build_object('account_code', v_new.account_code, 'name', v_new.name, 'name_ar', v_new.name_ar,
          'account_type', v_new.account_type, 'parent_code', v_parent.account_code, 'type_from_parent', nullif(trim(p_payload->>'account_type'), '') is null and v_type is not null));
  return jsonb_build_object('account', to_jsonb(v_new));
end $$;

-- ------------------------------------------------------------------ rounding account for the opening balance
-- Records the accountant's choice (or clears it with null). The opening balance is still posted by v18's function,
-- which is given the account at that moment.
create or replace function acc_set_opening_rounding_account(p_account uuid, p_actor uuid default null) returns jsonb language plpgsql as $$
declare v_acc acc_chart_of_accounts%rowtype; v_id uuid; v_old uuid;
begin
  perform pg_advisory_xact_lock(hashtext('acc_opening_balance'));
  if exists (select 1 from acc_opening_balances where reversed_at is null) then raise exception 'ACC:OPENING_ALREADY_POSTED'; end if;
  if p_account is not null then
    select * into v_acc from acc_chart_of_accounts where id = p_account;
    if not found then raise exception 'ACC:ACCOUNT_NOT_FOUND'; end if;
    if not v_acc.is_active then raise exception 'ACC:ACCOUNT_INACTIVE'; end if;
    if not v_acc.is_postable then raise exception 'ACC:ACCOUNT_NOT_POSTABLE'; end if;
  end if;
  select id, opening_rounding_account_id into v_id, v_old from acc_settings order by updated_at limit 1 for update;
  if v_id is not null and v_old is not distinct from p_account then
    return jsonb_build_object('opening_rounding_account_id', p_account, 'changed', false);
  end if;
  if v_id is null then
    if p_account is null then return jsonb_build_object('opening_rounding_account_id', null, 'changed', false); end if;
    insert into acc_settings (opening_rounding_account_id) values (p_account);
  else
    update acc_settings set opening_rounding_account_id = p_account, updated_at = now() where id = v_id;
  end if;
  insert into acc_setup_audit (area, action, ref, actor, detail)
  values ('opening_balance', case when p_account is null then 'rounding_account_cleared' else 'rounding_account_chosen' end, p_account::text, p_actor,
          jsonb_build_object('from_account_id', v_old, 'to_account_id', p_account, 'account_code', v_acc.account_code, 'account_type', v_acc.account_type));
  return jsonb_build_object('opening_rounding_account_id', p_account, 'changed', true);
end $$;

-- ------------------------------------------------------------------ open decisions
-- Read-only. The figures behind every business decision that setup still needs, for p_cutover (default: the cutover
-- date that is set, otherwise the day after the last entry of the ledger copy). Nothing is decided here.
create or replace function acc_setup_decisions(p_cutover date default null) returns jsonb language plpgsql stable as $$
declare v_settings record; v_first date; v_last date; v_synced timestamptz; v_eval date; v_basis text; v_prev jsonb; v_fy date; v_next date;
        v_cutover jsonb; v_rounding jsonb; v_drafts jsonb; v_types jsonb; v_round_acc jsonb; v_opening boolean;
begin
  select cutover_date, opening_rounding_account_id into v_settings from acc_settings order by updated_at limit 1;
  select min(entry_date), max(entry_date), max(last_synced_at) into v_first, v_last, v_synced
    from erp_smartlife_journal_entries where tenant_id = 'alfarooque' and source_system = 'smartlife';
  v_opening := exists (select 1 from acc_opening_balances where reversed_at is null);
  v_eval := coalesce(p_cutover, v_settings.cutover_date, v_last + 1);
  v_basis := case when p_cutover is not null then 'requested' when v_settings.cutover_date is not null then 'configured'
                  when v_last is not null then 'day_after_last_entry' end;

  if v_eval is not null then
    v_prev := acc_opening_balance_preview(v_eval);
    v_fy := acc_fiscal_year_start(v_eval);
    v_next := (v_fy + interval '1 year')::date;
    select jsonb_build_object(
             'evaluated_date', v_eval, 'balance_date', v_eval - 1,
             'difference_as_stored', coalesce(sum((r->>'own_balance')::numeric), 0),
             'difference_as_stored_text', coalesce(sum((r->>'own_balance')::numeric), 0)::text,
             'residual_rounded', coalesce(sum(round((r->>'own_balance')::numeric, 2)), 0),
             'residual_rounded_text', coalesce(sum(round((r->>'own_balance')::numeric, 2)), 0)::text,
             'rounded_debit', coalesce(sum(greatest(round((r->>'own_balance')::numeric, 2), 0)), 0),
             'rounded_credit', coalesce(sum(greatest(-round((r->>'own_balance')::numeric, 2), 0)), 0),
             'accounts_with_balance', count(*) filter (where (r->>'own_balance')::numeric <> 0),
             'accounts_with_fraction_below_halala', count(*) filter (where (r->>'own_balance')::numeric <> round((r->>'own_balance')::numeric, 2)),
             'largest_decimal_places', coalesce(max(scale((r->>'own_balance')::numeric)), 0))
      into v_rounding
      from jsonb_array_elements(v_prev->'rows') r;
    select jsonb_build_object(
             'configured_date', v_settings.cutover_date, 'evaluated_date', v_eval, 'evaluated_because', v_basis, 'balance_date', v_eval - 1,
             'fiscal_year_start', v_fy, 'next_fiscal_year_start', v_next,
             'first_entry_date', v_first, 'last_entry_date', v_last, 'last_synced_at', v_synced,
             'year_opening_entries', (v_prev->'source'->>'year_opening_entries')::integer,
             'movement_entries', (v_prev->'source'->>'movement_entries')::integer,
             'drafts_left_out', (v_prev->'source'->>'unposted_left_out')::integer,
             'after_last_entry', v_last is not null and v_eval - 1 > v_last,
             'days_after_last_entry', case when v_last is not null then greatest((v_eval - 1) - v_last, 0) end,
             'source_entries_not_carried', (select count(*) from erp_smartlife_journal_entries e
                 where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.posting_status is distinct from 'unposted'
                   and e.entry_type is distinct from 'open_dailymove' and e.entry_date >= v_eval),
             'blockers', v_prev->'blockers', 'lines', (v_prev->'totals'->>'lines')::integer,
             'total_debit', (v_prev->'totals'->>'debit')::numeric, 'total_credit', (v_prev->'totals'->>'credit')::numeric,
             'accounts_with_balance_without_type', (v_prev->'totals'->>'without_type')::integer,
             'profit_and_loss', (select jsonb_build_object(
                   'revenue_accounts', count(*) filter (where r->>'account_type' = 'Revenue'),
                   'expense_accounts', count(*) filter (where r->>'account_type' = 'Expense'),
                   'revenue_net_credit', coalesce(-sum((r->>'own_balance')::numeric) filter (where r->>'account_type' = 'Revenue'), 0),
                   'expense_net_debit', coalesce(sum((r->>'own_balance')::numeric) filter (where r->>'account_type' = 'Expense'), 0),
                   'profit_carried', coalesce(-sum((r->>'own_balance')::numeric) filter (where r->>'account_type' in ('Revenue', 'Expense')), 0))
                 from jsonb_array_elements(v_prev->'rows') r where (r->>'own_balance')::numeric <> 0))
      into v_cutover;
  else
    v_cutover := jsonb_build_object('configured_date', v_settings.cutover_date, 'evaluated_date', null, 'first_entry_date', v_first, 'last_entry_date', v_last, 'last_synced_at', v_synced);
    v_rounding := jsonb_build_object('evaluated_date', null);
  end if;

  -- The fiscal year the ledger copy ends in, and the one after it: what the two cutover options rest on. These do not
  -- depend on the date being evaluated.
  if v_last is not null then
    v_fy := acc_fiscal_year_start(v_last);
    v_next := (v_fy + interval '1 year')::date;
    v_cutover := v_cutover || jsonb_build_object(
      'ledger_fiscal_year_start', v_fy, 'ledger_next_fiscal_year_start', v_next,
      'ledger_year_opening_entries', (select count(*) from erp_smartlife_journal_entries e
          where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.posting_status is distinct from 'unposted'
            and e.entry_type = 'open_dailymove' and e.entry_date >= v_fy and e.entry_date < v_next),
      'ledger_next_year_opening_entries', (select count(*) from erp_smartlife_journal_entries e
          where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.posting_status is distinct from 'unposted'
            and e.entry_type = 'open_dailymove' and e.entry_date >= v_next and e.entry_date < (v_next + interval '1 year')::date));
  end if;

  select jsonb_build_object('id', c.id, 'account_code', c.account_code, 'name', c.name, 'name_ar', c.name_ar, 'account_type', c.account_type,
           'is_active', c.is_active, 'is_postable', c.is_postable) into v_round_acc
    from acc_chart_of_accounts c where c.id = v_settings.opening_rounding_account_id;

  select coalesce(jsonb_agg(jsonb_build_object('entry_id', d.entry_id, 'entry_number', d.entry_number, 'entry_date', d.entry_date, 'entry_type', d.entry_type,
           'description', d.description, 'amount', d.amount, 'lines', d.lines) order by d.entry_date, d.entry_id), '[]'::jsonb)
    into v_drafts
    from (select e.entry_id, e.entry_number, e.entry_date, e.entry_type, e.description,
                 (select coalesce(sum(l.value) filter (where l.side = 'debit'), 0) from erp_smartlife_journal_lines l
                   where l.tenant_id = e.tenant_id and l.source_system = e.source_system and l.entry_id = e.entry_id) as amount,
                 (select count(*) from erp_smartlife_journal_lines l
                   where l.tenant_id = e.tenant_id and l.source_system = e.source_system and l.entry_id = e.entry_id) as lines
            from erp_smartlife_journal_entries e
           where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.posting_status = 'unposted') d;

  v_types := acc_account_type_suggestions()->'summary';

  return jsonb_build_object(
    'opening_posted', v_opening,
    'account_types', v_types,
    'posting_accounts', jsonb_build_object(
      'mapped', (select coalesce(jsonb_agg(p.key order by p.key), '[]'::jsonb) from acc_posting_accounts p),
      'unfit', (select coalesce(jsonb_agg(p.key order by p.key), '[]'::jsonb) from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id
                 where not c.is_active or not c.is_postable or not acc_posting_type_ok(p.key, c.account_type))),
    'cutover', v_cutover,
    'rounding', v_rounding || jsonb_build_object('chosen_account', v_round_acc),
    'drafts', jsonb_build_object('count', jsonb_array_length(v_drafts), 'entries', v_drafts));
end $$;

-- ------------------------------------------------------------------ access
-- Only the server (service role) may read the table or call these functions.
do $$
declare r text; f text; t text;
begin
  foreach t in array array['acc_source_chart_meta'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant select, insert, update on public.%I to service_role', t); end if;
  end loop;
  foreach f in array array[
    'acc_source_type_candidates(text)', 'acc_load_source_chart_meta(jsonb,uuid)', 'acc_account_type_suggestions()',
    'acc_apply_account_types(jsonb,uuid,text)', 'acc_accept_certain_types(uuid,uuid)', 'acc_posting_account_recommendations()',
    'acc_posting_heading_accounts(uuid)', 'acc_create_account(jsonb,uuid)', 'acc_set_opening_rounding_account(uuid,uuid)',
    'acc_setup_decisions(date)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

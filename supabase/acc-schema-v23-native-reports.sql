-- Accounting v23: financial reports of the books kept here, alone ("native") and together with the imported SmartLife
-- ledger ("combined").
--
-- Additive, re-runnable and READ-ONLY: one view and functions that only select. Nothing is written anywhere, no table
-- is created or altered, and no existing function or view is replaced. Run after v05-v22 and erp-schema-v02.
-- After applying on Supabase, re-run acc-schema-v20-function-grants.sql (the access block at the end of this file
-- already does the same for the objects below).
--
-- What it adds
--   acc_report_ledger_lines        view: every POSTED ledger line of both ledgers in one shape (src = 'native' | 'imported').
--   acc_report_window              the one definition of which lines a report over [from, to] may use, per basis.
--   acc_report_scope_lines         the lines of the view inside that window, each marked 'opening' or 'movement'.
--   acc_report_trial_balance       opening / debit / credit per account (own figures; the app totals the headings).
--   acc_report_account_ledger      one account: opening balance and its lines (the app adds the running balance).
--   acc_report_journal             journal listing (Daily Move) of the native entries of a period.
--   acc_report_cash_flow           direct-method cash flow: the counterpart lines of every entry that touches a cash account.
--   acc_report_cash_flow_lines     the entries behind one line of the cash flow.
--   acc_report_payments            native receipt / payment vouchers with their documents and posted accounts.
--   acc_report_aging               open documents of the register for receivables / payables aging.
--   acc_report_vat_check           VAT of the native documents against the movement of the VAT accounts.
--   acc_report_cost_centers(+_lines)  imported lines by cost centre; says why native lines have none.
--   acc_report_inventory           what the database holds about the value of stock, with what is missing.
--   acc_report_entry               one journal entry with its lines and the document behind it (drill-down).
--
-- Rules (single definition: acc_report_window; every report uses it)
--   Imported ledger: posted entries only (posting_status is distinct from 'unposted'). A fiscal year's opening is that
--     year's 'open_dailymove' entries; movement is every other entry of the year. Earlier years are never added.
--   Native basis: native posted entries only. Everything dated before p_from is opening, and so is an opening-balance
--     entry (or its reversal) dated p_from itself. This is exactly acc_native_trial_balance (v18).
--   Combined basis: the imported ledger before the cutover date plus the native ledger on and after it. The native
--     opening-balance entry restates the imported closing balances, so the combined basis NEVER uses it (nor its
--     reversal): it uses the imported entries instead. One or the other, never both.
--       no cutover date          imported only, within the fiscal year of p_from;
--       p_to before the cutover  imported only, within the fiscal year of p_from;
--       p_from before, p_to on/after the cutover   imported year opening + imported movement up to the day before the
--                                cutover + native movement from the cutover; both dates in the cutover's fiscal year;
--       p_from on/after the cutover   opening = imported balance on the day before the cutover (year opening of the
--                                cutover's fiscal year + its movement) + native movement before p_from; movement = native.
--     A range whose imported part would cross a fiscal-year boundary is refused (ACC:RANGE_SPANS_FISCAL_YEARS): the
--     old ERP closes a year through its next opening entry, so adding two of its years would count balances twice.
--   Cash accounts: the accounts mapped to the posting roles 'cash' and 'bank'. Nothing else is assumed to be cash; a
--     caller may name one heading above a mapped account to include every account below it.
--
-- Rollback
--   drop function if exists acc_report_entry(text, text), acc_report_inventory(date), acc_report_cost_center_lines(text, date, date),
--     acc_report_cost_centers(date, date), acc_report_vat_check(date, date), acc_report_aging(text, date), acc_report_payments(date, date, text),
--     acc_report_cash_flow_lines(date, date, text, text, text), acc_report_cash_flow(date, date, text, text), acc_report_journal(date, date),
--     acc_report_account_ledger(text, date, date, text), acc_report_trial_balance(date, date, text), acc_report_scope_lines(date, date, text),
--     acc_report_window(date, date, text);
--   drop view if exists acc_report_ledger_lines;

begin;

-- ------------------------------------------------------------------ both ledgers, one shape
create or replace view public.acc_report_ledger_lines
with (security_invoker = true) as
select 'native'::text as src, e.id::text as entry_key, e.entry_date, e.journal_number as entry_no,
       coalesce(e.source_type, 'manual') as entry_kind,
       coalesce(e.source_type, '') in ('opening_balance', 'opening_balance_reversal') as is_opening,
       e.reference, e.description as entry_description, e.source_id::text as source_ref,
       c.account_code, c.name as account_name, l.description as line_description,
       l.debit::numeric as debit, l.credit::numeric as credit,
       null::text as cost_center_number, null::text as cost_center_name,
       extract(epoch from e.created_at)::numeric as entry_order,
       (case when l.debit <> 0 then 0 else 1 end)::numeric as line_seq, l.id::text as line_key
  from public.acc_journal_lines l
  join public.acc_journal_entries e on e.id = l.entry_id
  join public.acc_chart_of_accounts c on c.id = l.account_id
 where e.status = 'Posted'
union all
select 'imported'::text, e.entry_id, e.entry_date, e.entry_number,
       coalesce(e.entry_type, 'unknown'),
       coalesce(e.entry_type = 'open_dailymove', false),
       e.reference_number, e.description, e.related_id,
       coalesce(l.account_number, ''), l.account_name, l.statement,
       case when l.side = 'debit' then l.value else 0 end, case when l.side = 'credit' then l.value else 0 end,
       l.cost_center_number, l.cost_center_name,
       e.entry_seq::numeric, l.line_index::numeric, l.id::text
  from public.erp_smartlife_journal_lines l
  join public.erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
 where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
   and e.posting_status is distinct from 'unposted';

comment on view public.acc_report_ledger_lines is
  'Posted ledger lines of the native books and of the imported SmartLife ledger copy in one shape (v23). Read-only. Reports never read it directly: acc_report_scope_lines applies the cutover rule.';

-- ------------------------------------------------------------------ the window: which lines a report may use
-- All *_to dates are exclusive. An empty part has from = to.
--   imp_open_from..imp_open_to   imported year-opening entries counted as opening
--   imp_from..imp_to             imported other entries counted; those dated before imp_split are opening, the rest movement
--   nat_from..nat_to             native entries counted; those dated before nat_split are opening, the rest movement
create or replace function acc_report_window(p_from date, p_to date, p_basis text default 'native') returns jsonb language plpgsql stable as $$
declare v_c date; v_fs date; v_fe date; v_imp_to date; v_mode text; v_parts jsonb;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  if p_from < date '1900-01-01' or p_to > date '2200-12-31' then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  if p_basis is null or p_basis not in ('native', 'combined') then raise exception 'ACC:INVALID_BASIS'; end if;
  select cutover_date into v_c from acc_settings order by updated_at limit 1;

  if p_basis = 'native' then
    return jsonb_build_object('basis', 'native', 'mode', 'native', 'cutover_date', v_c, 'date_from', p_from, 'date_to', p_to,
      'fiscal_year_start', null,
      'imp_open_from', p_from, 'imp_open_to', p_from, 'imp_from', p_from, 'imp_split', p_from, 'imp_to', p_from,
      'nat_from', date '0001-01-01', 'nat_split', p_from, 'nat_to', p_to + 1,
      'parts', jsonb_build_array(
        jsonb_build_object('source', 'native', 'role', 'opening', 'to', p_from - 1, 'opening_journal', 'when dated on or before the first day'),
        jsonb_build_object('source', 'native', 'role', 'movement', 'from', p_from, 'to', p_to)));
  end if;

  if v_c is null or p_from < v_c then
    v_fs := acc_fiscal_year_start(p_from);
    v_fe := (v_fs + interval '1 year')::date;
    v_imp_to := least(p_to + 1, coalesce(v_c, p_to + 1));
    if v_imp_to > v_fe then
      raise exception 'ACC:RANGE_SPANS_FISCAL_YEARS' using detail = 'The imported ledger is read one fiscal year at a time; ' || p_from || ' is in the year that ends on ' || (v_fe - 1) || '.';
    end if;
    if v_c is not null and p_to >= v_c and acc_fiscal_year_start(v_c) <> v_fs then
      raise exception 'ACC:RANGE_SPANS_FISCAL_YEARS' using detail = 'The cutover date ' || v_c || ' starts another fiscal year than ' || p_from || '.';
    end if;
    v_mode := case when v_c is null then 'imported_only' when p_to < v_c then 'before_cutover' else 'crossing' end;
    v_parts := jsonb_build_array(
      jsonb_build_object('source', 'imported', 'role', 'opening', 'from', v_fs, 'to', p_from - 1, 'year_opening_entries', true),
      jsonb_build_object('source', 'imported', 'role', 'movement', 'from', p_from, 'to', v_imp_to - 1));
    if v_mode = 'crossing' then
      v_parts := v_parts || jsonb_build_array(jsonb_build_object('source', 'native', 'role', 'movement', 'from', v_c, 'to', p_to, 'opening_journal', 'left out'));
    end if;
    return jsonb_build_object('basis', 'combined', 'mode', v_mode, 'cutover_date', v_c, 'date_from', p_from, 'date_to', p_to,
      'fiscal_year_start', v_fs,
      'imp_open_from', v_fs, 'imp_open_to', v_fe, 'imp_from', v_fs, 'imp_split', p_from, 'imp_to', v_imp_to,
      'nat_from', case when v_mode = 'crossing' then v_c else p_from end, 'nat_split', p_from,
      'nat_to', case when v_mode = 'crossing' then p_to + 1 else p_from end,
      'parts', v_parts);
  end if;

  v_fs := acc_fiscal_year_start(v_c);
  v_fe := (v_fs + interval '1 year')::date;
  return jsonb_build_object('basis', 'combined', 'mode', 'after_cutover', 'cutover_date', v_c, 'date_from', p_from, 'date_to', p_to,
    'fiscal_year_start', v_fs,
    'imp_open_from', v_fs, 'imp_open_to', v_fe, 'imp_from', v_fs, 'imp_split', v_c, 'imp_to', v_c,
    'nat_from', v_c, 'nat_split', p_from, 'nat_to', p_to + 1,
    'parts', jsonb_build_array(
      jsonb_build_object('source', 'imported', 'role', 'opening', 'from', v_fs, 'to', v_c - 1, 'year_opening_entries', true),
      jsonb_build_object('source', 'native', 'role', 'opening', 'from', v_c, 'to', p_from - 1, 'opening_journal', 'left out'),
      jsonb_build_object('source', 'native', 'role', 'movement', 'from', p_from, 'to', p_to, 'opening_journal', 'left out')));
end $$;

create or replace function acc_report_scope_lines(p_from date, p_to date, p_basis text default 'native')
returns table (bucket text, src text, entry_key text, entry_date date, entry_no text, entry_kind text, is_opening boolean, reference text,
               entry_description text, source_ref text, account_code text, account_name text, line_description text,
               debit numeric, credit numeric, cost_center_number text, cost_center_name text, entry_order numeric, line_seq numeric, line_key text)
language sql stable as $$
  with w as (select acc_report_window(p_from, p_to, p_basis) as j),
  v as (select j->>'basis' as basis,
               (j->>'imp_open_from')::date as iof, (j->>'imp_open_to')::date as iot,
               (j->>'imp_from')::date as ifr, (j->>'imp_split')::date as isp, (j->>'imp_to')::date as ito,
               (j->>'nat_from')::date as nfr, (j->>'nat_split')::date as nsp, (j->>'nat_to')::date as nto
          from w)
  select case
           when l.src = 'native' and v.basis = 'native'
             then case when l.entry_date < v.nsp or (l.is_opening and l.entry_date = v.nsp) then 'opening' else 'movement' end
           when l.src = 'native' then case when l.entry_date < v.nsp then 'opening' else 'movement' end
           when l.is_opening or l.entry_date < v.isp then 'opening'
           else 'movement' end,
         l.src, l.entry_key, l.entry_date, l.entry_no, l.entry_kind, l.is_opening, l.reference, l.entry_description, l.source_ref,
         l.account_code, l.account_name, l.line_description, l.debit, l.credit, l.cost_center_number, l.cost_center_name,
         l.entry_order, l.line_seq, l.line_key
    from public.acc_report_ledger_lines l cross join v
   where (l.src = 'native' and l.entry_date >= v.nfr and l.entry_date < v.nto and (v.basis = 'native' or not l.is_opening))
      or (l.src = 'imported' and v.basis = 'combined'
          and ((l.is_opening and l.entry_date >= v.iof and l.entry_date < v.iot)
            or (not l.is_opening and l.entry_date >= v.ifr and l.entry_date < v.ito)));
$$;

-- ------------------------------------------------------------------ trial balance (own figures per account)
-- One row per account of the chart, plus one per imported account number that is not in the chart (in_chart = false:
-- it has no type here, so the statements list it as untyped). Every chart account is returned, also without figures,
-- so the app can total a heading from the accounts below it; the app adds heading totals, totals and the balance check.
create or replace function acc_report_trial_balance(p_from date, p_to date, p_basis text default 'native') returns jsonb language plpgsql stable as $$
declare v_w jsonb; v_rows jsonb; v_roles jsonb;
begin
  v_w := acc_report_window(p_from, p_to, p_basis);
  with own as (
    select s.account_code, max(s.account_name) as line_name,
           sum(case when s.bucket = 'opening' then s.debit - s.credit else 0 end) as opening,
           sum(case when s.bucket = 'movement' then s.debit else 0 end) as debit,
           sum(case when s.bucket = 'movement' then s.credit else 0 end) as credit
      from acc_report_scope_lines(p_from, p_to, p_basis) s
     group by s.account_code),
  shaped as (
    select coalesce(c.account_code, o.account_code) as account_code, c.id, coalesce(c.name, o.line_name, '') as name, c.name_ar,
           c.account_type, c.parent_id, coalesce(c.is_postable, true) as is_postable, coalesce(c.is_active, true) as is_active,
           c.id is not null as in_chart,
           coalesce(o.opening, 0) as opening, coalesce(o.debit, 0) as debit, coalesce(o.credit, 0) as credit
      from acc_chart_of_accounts c
      full join own o on o.account_code = c.account_code)
  select coalesce(jsonb_agg(jsonb_build_object(
           'account_id', id, 'account_code', account_code, 'name', name, 'name_ar', name_ar, 'account_type', account_type,
           'parent_id', parent_id, 'is_postable', is_postable, 'is_active', is_active, 'in_chart', in_chart,
           'own_opening', opening, 'own_debit', debit, 'own_credit', credit, 'own_closing', opening + debit - credit)
           order by account_code collate "C"), '[]'::jsonb)
    into v_rows
    from shaped;
  select coalesce(jsonb_object_agg(x.account_code, x.keys), '{}'::jsonb) into v_roles
    from (select c.account_code, jsonb_agg(p.key order by p.key) as keys
            from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id group by c.account_code) x;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'basis', p_basis, 'scope', v_w, 'cutover_date', v_w->'cutover_date',
    'rows', v_rows, 'roles', v_roles);
end $$;

-- ------------------------------------------------------------------ general ledger of one account
create or replace function acc_report_account_ledger(p_account_code text, p_from date, p_to date, p_basis text default 'native') returns jsonb language plpgsql stable as $$
declare v_w jsonb; v_acc jsonb; v_open numeric; v_lines jsonb; v_name text;
begin
  if nullif(btrim(coalesce(p_account_code, '')), '') is null then raise exception 'ACC:ACCOUNT_REQUIRED'; end if;
  v_w := acc_report_window(p_from, p_to, p_basis);
  select coalesce(sum(s.debit - s.credit) filter (where s.bucket = 'opening'), 0), max(s.account_name),
         coalesce(jsonb_agg(jsonb_build_object(
           'src', s.src, 'entry_key', s.entry_key, 'entry_date', s.entry_date, 'entry_no', s.entry_no, 'entry_kind', s.entry_kind,
           'reference', s.reference, 'description', coalesce(nullif(s.line_description, ''), s.entry_description),
           'entry_description', s.entry_description, 'cost_center', s.cost_center_name, 'debit', s.debit, 'credit', s.credit)
           order by s.entry_date, s.src, s.entry_order, s.entry_key, s.line_seq, s.line_key) filter (where s.bucket = 'movement'), '[]'::jsonb)
    into v_open, v_name, v_lines
    from acc_report_scope_lines(p_from, p_to, p_basis) s
   where s.account_code = p_account_code;
  select jsonb_build_object('account_id', c.id, 'account_code', c.account_code, 'name', c.name, 'name_ar', c.name_ar, 'account_type', c.account_type,
                            'is_postable', c.is_postable, 'in_chart', true)
    into v_acc from acc_chart_of_accounts c where c.account_code = p_account_code;
  if v_acc is null then
    if v_name is null and not exists (select 1 from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.account_number = p_account_code) then
      raise exception 'ACC:ACCOUNT_NOT_FOUND';
    end if;
    v_acc := jsonb_build_object('account_id', null, 'account_code', p_account_code, 'name', coalesce(v_name, ''), 'name_ar', null, 'account_type', null, 'in_chart', false);
  end if;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'basis', p_basis, 'scope', v_w, 'account', v_acc, 'opening', v_open, 'lines', v_lines);
end $$;

-- ------------------------------------------------------------------ journal listing of the native entries (Daily Move)
-- Every posted native entry dated in the period, the opening-balance entry included: this is a listing, not a balance.
create or replace function acc_report_journal(p_from date, p_to date) returns jsonb language plpgsql stable as $$
declare v_lines jsonb; v_entries bigint;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'entry_key', l.entry_key, 'entry_date', l.entry_date, 'entry_no', l.entry_no, 'entry_kind', l.entry_kind, 'reference', l.reference,
           'account_code', l.account_code, 'account_name', l.account_name,
           'description', coalesce(nullif(l.line_description, ''), l.entry_description), 'debit', l.debit, 'credit', l.credit)
           order by l.entry_date, l.entry_order, l.entry_key, l.line_seq, l.line_key), '[]'::jsonb),
         count(distinct l.entry_key)
    into v_lines, v_entries
    from public.acc_report_ledger_lines l
   where l.src = 'native' and l.entry_date >= p_from and l.entry_date <= p_to;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'lines', v_lines, 'entries', v_entries,
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1));
end $$;

-- ------------------------------------------------------------------ cash flow, direct method
-- Cash accounts = the accounts mapped to the posting roles cash and bank; with p_cash_root (the number of a heading
-- above one of them) also every account numbered below that heading. For every entry of the period that touches a
-- cash account, each of its other lines is one flow: credit - debit of that line is cash received (positive) or paid
-- (negative) because of that account. The lines of a balanced entry add up to the change in cash, so
-- opening cash + flows = closing cash whenever the entries balance. The app classifies the flows; nothing is
-- classified here.
create or replace function acc_report_cash_flow(p_from date, p_to date, p_basis text default 'native', p_cash_root text default null) returns jsonb language plpgsql stable as $$
declare v_w jsonb; v_root text := nullif(btrim(coalesce(p_cash_root, '')), ''); v_accounts jsonb; v_flows jsonb; v_transfers jsonb; v_headings jsonb; v_mapped integer;
begin
  v_w := acc_report_window(p_from, p_to, p_basis);
  select count(*) into v_mapped from acc_posting_accounts p where p.key in ('cash', 'bank');
  -- Headings that may be named: the ancestors (by numbering) of a mapped cash or bank account.
  select coalesce(jsonb_agg(jsonb_build_object('account_code', h.account_code, 'name', h.name, 'name_ar', h.name_ar) order by h.account_code collate "C"), '[]'::jsonb)
    into v_headings
    from acc_chart_of_accounts h
   where exists (select 1 from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id
                  where p.key in ('cash', 'bank') and length(c.account_code) > length(h.account_code) and left(c.account_code, length(h.account_code)) = h.account_code);
  if v_root is not null and not exists (select 1 from jsonb_array_elements(v_headings) x where x->>'account_code' = v_root) then
    raise exception 'ACC:INVALID_CASH_HEADING';
  end if;

  with s as materialized (select * from acc_report_scope_lines(p_from, p_to, p_basis)),
  mapped as (
    select c.account_code, string_agg(p.key, ',' order by p.key) as keys
      from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id
     where p.key in ('cash', 'bank') group by c.account_code),
  cash as (
    select m.account_code, m.keys from mapped m
    union
    select x.account_code, null::text
      from (select account_code from acc_chart_of_accounts union select distinct account_code from s) x
     where v_root is not null and length(x.account_code) > length(v_root) and left(x.account_code, length(v_root)) = v_root
       and not exists (select 1 from mapped m where m.account_code = x.account_code)),
  per_cash as (
    select k.account_code, max(k.keys) as keys,
           coalesce(sum(s.debit - s.credit) filter (where s.bucket = 'opening'), 0) as opening,
           coalesce(sum(s.debit) filter (where s.bucket = 'movement'), 0) as debit,
           coalesce(sum(s.credit) filter (where s.bucket = 'movement'), 0) as credit,
           max(s.account_name) as line_name
      from cash k left join s on s.account_code = k.account_code
     group by k.account_code),
  touched as (
    select s.src, s.entry_key, bool_or(s.is_opening) as is_opening, sum(s.debit - s.credit) as cash_delta, sum(s.debit) as cash_debit
      from s where s.bucket = 'movement' and s.account_code in (select account_code from cash)
     group by s.src, s.entry_key),
  others as (
    select s.src, s.entry_key, s.account_code, s.account_name, s.is_opening, s.credit - s.debit as amount
      from s join touched t on t.src = s.src and t.entry_key = s.entry_key
     where s.bucket = 'movement' and s.account_code not in (select account_code from cash)),
  cp as (
    select o.src, o.account_code, max(o.account_name) as line_name, o.is_opening, sum(o.amount) as amount, count(distinct o.entry_key) as entries
      from others o group by o.src, o.account_code, o.is_opening)
  select
    (select coalesce(jsonb_agg(jsonb_build_object('account_code', pc.account_code, 'name', coalesce(c.name, pc.line_name, ''), 'name_ar', c.name_ar,
              'roles', pc.keys, 'opening', pc.opening, 'debit', pc.debit, 'credit', pc.credit, 'closing', pc.opening + pc.debit - pc.credit)
              order by pc.account_code collate "C"), '[]'::jsonb)
       from per_cash pc left join acc_chart_of_accounts c on c.account_code = pc.account_code),
    (select coalesce(jsonb_agg(jsonb_build_object('src', cp.src, 'account_code', cp.account_code, 'name', coalesce(c.name, cp.line_name, ''), 'name_ar', c.name_ar,
              'account_type', c.account_type, 'in_chart', c.id is not null,
              'roles', (select coalesce(jsonb_agg(p.key order by p.key), '[]'::jsonb) from acc_posting_accounts p where p.account_id = c.id),
              'opening_journal', cp.is_opening, 'amount', cp.amount, 'entries', cp.entries)
              order by cp.account_code collate "C", cp.src, cp.is_opening), '[]'::jsonb)
       from cp left join acc_chart_of_accounts c on c.account_code = cp.account_code),
    (select jsonb_build_object('entries', count(*), 'turnover', coalesce(sum(t.cash_debit), 0), 'net', coalesce(sum(t.cash_delta), 0))
       from touched t where not exists (select 1 from others o where o.src = t.src and o.entry_key = t.entry_key))
    into v_accounts, v_flows, v_transfers;

  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'basis', p_basis, 'scope', v_w,
    'cash_accounts', v_accounts, 'cash_accounts_mapped', v_mapped, 'cash_root', v_root, 'cash_headings', v_headings,
    'flows', v_flows, 'cash_only_entries', v_transfers);
end $$;

-- The lines behind one flow of the cash flow: lines of p_account_code in entries of the period that touch a cash account.
create or replace function acc_report_cash_flow_lines(p_from date, p_to date, p_basis text, p_cash_root text, p_account_code text) returns jsonb language plpgsql stable as $$
declare v_root text := nullif(btrim(coalesce(p_cash_root, '')), ''); v_lines jsonb;
begin
  if nullif(btrim(coalesce(p_account_code, '')), '') is null then raise exception 'ACC:ACCOUNT_REQUIRED'; end if;
  perform acc_report_window(p_from, p_to, p_basis);
  with s as materialized (select * from acc_report_scope_lines(p_from, p_to, p_basis) where bucket = 'movement'),
  cash as (
    select c.account_code from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id where p.key in ('cash', 'bank')
    union
    select x.account_code from (select account_code from acc_chart_of_accounts union select distinct account_code from s) x
     where v_root is not null and length(x.account_code) > length(v_root) and left(x.account_code, length(v_root)) = v_root),
  touched as (select distinct s.src, s.entry_key from s where s.account_code in (select account_code from cash))
  select coalesce(jsonb_agg(jsonb_build_object('src', s.src, 'entry_key', s.entry_key, 'entry_date', s.entry_date, 'entry_no', s.entry_no,
           'entry_kind', s.entry_kind, 'reference', s.reference, 'description', coalesce(nullif(s.line_description, ''), s.entry_description),
           'opening_journal', s.is_opening, 'amount', s.credit - s.debit)
           order by s.entry_date, s.src, s.entry_order, s.entry_key, s.line_seq, s.line_key), '[]'::jsonb)
    into v_lines
    from s join touched t on t.src = s.src and t.entry_key = s.entry_key
   where s.account_code = p_account_code and s.account_code not in (select account_code from cash);
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'basis', p_basis, 'account_code', p_account_code, 'lines', v_lines);
end $$;

-- ------------------------------------------------------------------ native receipt and payment vouchers
-- p_direction 'in' = money received (payment_type 'receipt'), 'out' = money paid (payment_type 'payment').
-- Only vouchers posted to the ledger through the posting functions (they carry their journal entry). A credit applied
-- from one document to another moves no money and has no entry, so it is not listed.
create or replace function acc_report_payments(p_from date, p_to date, p_direction text) returns jsonb language plpgsql stable as $$
declare v_rows jsonb;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  if p_direction is null or p_direction not in ('in', 'out') then raise exception 'ACC:INVALID_DIRECTION'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'payment_number', p.payment_number, 'payment_date', p.payment_date, 'party_name', p.party_name, 'amount', p.amount,
           'currency', p.currency, 'account_key', p.account_key, 'purpose', p.purpose, 'reference', p.reference, 'notes', p.notes,
           'reversed', p.reversed_at is not null, 'reversed_at', p.reversed_at, 'reversal_reason', p.reversal_reason,
           'entry_key', p.journal_entry_id, 'journal_number', e.journal_number, 'entry_description', e.description,
           'debit_accounts', (select coalesce(jsonb_agg(jsonb_build_object('code', c.account_code, 'name', c.name, 'name_ar', c.name_ar) order by c.account_code), '[]'::jsonb)
                                from acc_journal_lines l join acc_chart_of_accounts c on c.id = l.account_id where l.entry_id = p.journal_entry_id and l.debit <> 0),
           'credit_accounts', (select coalesce(jsonb_agg(jsonb_build_object('code', c.account_code, 'name', c.name, 'name_ar', c.name_ar) order by c.account_code), '[]'::jsonb)
                                 from acc_journal_lines l join acc_chart_of_accounts c on c.id = l.account_id where l.entry_id = p.journal_entry_id and l.credit <> 0),
           'documents', (select coalesce(jsonb_agg(jsonb_build_object(
                             'kind', case when a.invoice_id is not null then 'invoice' when a.bill_id is not null then 'bill' else 'imported' end,
                             'id', coalesce(a.invoice_id, a.bill_id), 'record_type', a.source_record_type, 'external_id', a.source_external_id,
                             'number', coalesce(i.invoice_number, b.bill_number, r.source_reference, a.source_external_id), 'amount', a.amount) order by a.created_at, a.id), '[]'::jsonb)
                           from acc_payment_allocations a
                           left join acc_invoices i on i.id = a.invoice_id
                           left join acc_bills b on b.id = a.bill_id
                           left join erp_financial_source_records r on r.tenant_id = 'alfarooque' and r.source_system = 'smartlife'
                                 and r.record_type = a.source_record_type and r.external_id = a.source_external_id
                          where a.payment_id = p.id))
           order by p.payment_date, p.payment_number, p.id), '[]'::jsonb)
    into v_rows
    from acc_payments p
    join acc_journal_entries e on e.id = p.journal_entry_id
   where p.payment_type = case p_direction when 'in' then 'receipt' else 'payment' end
     and p.payment_date >= p_from and p.payment_date <= p_to;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'direction', p_direction, 'payments', v_rows,
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1));
end $$;

-- ------------------------------------------------------------------ aging: the open documents of the register
-- Exactly the register's rows that count in totals (in_totals) for one side, dated on or before p_as_of, whose balance
-- (rounded to halalas, as every screen prints it) is not zero. Balances are as they stand now: the register keeps no
-- history of a balance, so p_as_of sets the age of each document and leaves out later documents; it does not undo
-- later payments. The app builds the buckets.
create or replace function acc_report_aging(p_side text, p_as_of date) returns jsonb language plpgsql stable as $$
declare v_docs jsonb;
begin
  if p_side is null or p_side not in ('sale', 'purchase') then raise exception 'ACC:INVALID_SIDE'; end if;
  if p_as_of is null then raise exception 'ACC:INVALID_DATE'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'doc_key', r.doc_key, 'source', r.source, 'native_id', r.native_id, 'external_id', r.external_id, 'number', r.number, 'party', r.party,
           'doc_date', r.doc_date, 'due_date', r.due_date, 'currency', r.currency, 'total_amount', r.total_amount, 'paid_amount', r.paid_amount,
           'balance', round(r.balance_amount, 2), 'status', r.status, 'settled_here', r.settled_amount)
           order by r.party, r.doc_date, r.doc_key), '[]'::jsonb)
    into v_docs
    from public.acc_document_register r
   where r.doc_type = p_side and r.in_totals and round(coalesce(r.balance_amount, 0), 2) <> 0
     and (r.doc_date is null or r.doc_date <= p_as_of);
  return jsonb_build_object('side', p_side, 'as_of', p_as_of, 'documents', v_docs,
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1));
end $$;

-- ------------------------------------------------------------------ VAT: native documents against the VAT accounts
-- Documents: native invoices and bills that count in totals (posted through the posting functions, dated on or after
-- the cutover date), their full reversals (on the date of the reversal entry) and their credit / debit notes.
-- Ledger: movement of the accounts mapped to output_vat and input_vat in native entries dated in the period, the
-- opening-balance entry left out, split by what posted it. When both roles share one account the two sides can only be
-- told apart by what posted each entry, which is what by_source gives.
create or replace function acc_report_vat_check(p_from date, p_to date) returns jsonb language plpgsql stable as $$
declare v_c date; v_out uuid; v_in uuid; v_docs jsonb; v_ledger jsonb; v_from date;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select cutover_date into v_c from acc_settings order by updated_at limit 1;
  select account_id into v_out from acc_posting_accounts where key = 'output_vat';
  select account_id into v_in from acc_posting_accounts where key = 'input_vat';
  if v_c is null then
    return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'cutover_date', null, 'available', false, 'reason', 'NO_CUTOVER_DATE');
  end if;
  v_from := greatest(p_from, v_c);

  with inv as (
    select i.id, i.invoice_date as d, i.tax_amount as vat, i.subtotal as net, 'invoice'::text as kind from acc_invoices i
     where i.posted_at is not null and i.status in ('Posted', 'Partially Paid', 'Paid', 'Reversed') and i.invoice_date >= v_c
    union all
    select i.id, coalesce(e.entry_date, i.reversed_at::date), -i.tax_amount, -i.subtotal, 'invoice_reversal' from acc_invoices i
      left join acc_journal_entries e on e.id = i.reversal_entry_id
     where i.posted_at is not null and i.status = 'Reversed' and i.invoice_date >= v_c
    union all
    select n.id, n.note_date, case n.note_type when 'credit' then -n.tax_amount else n.tax_amount end,
           case n.note_type when 'credit' then -n.subtotal else n.subtotal end, 'invoice_' || n.note_type || '_note'
      from acc_adjustment_notes n join acc_invoices i on i.id = n.invoice_id
     where n.doc_type = 'invoice' and i.posted_at is not null and i.status in ('Posted', 'Partially Paid', 'Paid') and i.invoice_date >= v_c),
  bil as (
    select b.id, b.bill_date as d, b.tax_amount as vat, b.subtotal as net, 'bill'::text as kind from acc_bills b
     where b.posted_at is not null and b.status in ('Posted', 'Partially Paid', 'Paid', 'Reversed') and b.bill_date >= v_c
    union all
    select b.id, coalesce(e.entry_date, b.reversed_at::date), -b.tax_amount, -b.subtotal, 'bill_reversal' from acc_bills b
      left join acc_journal_entries e on e.id = b.reversal_entry_id
     where b.posted_at is not null and b.status = 'Reversed' and b.bill_date >= v_c
    union all
    select n.id, n.note_date, case n.note_type when 'credit' then -n.tax_amount else n.tax_amount end,
           case n.note_type when 'credit' then -n.subtotal else n.subtotal end, 'bill_' || n.note_type || '_note'
      from acc_adjustment_notes n join acc_bills b on b.id = n.bill_id
     where n.doc_type = 'bill' and b.posted_at is not null and b.status in ('Posted', 'Partially Paid', 'Paid') and b.bill_date >= v_c)
  select jsonb_build_object(
    'output_vat', (select coalesce(sum(vat), 0) from inv where d >= v_from and d <= p_to),
    'output_net', (select coalesce(sum(net), 0) from inv where d >= v_from and d <= p_to),
    'output_rows', (select count(*) from inv where d >= v_from and d <= p_to),
    'input_vat', (select coalesce(sum(vat), 0) from bil where d >= v_from and d <= p_to),
    'input_net', (select coalesce(sum(net), 0) from bil where d >= v_from and d <= p_to),
    'input_rows', (select count(*) from bil where d >= v_from and d <= p_to))
    into v_docs;

  with mv as (
    select l.account_id, coalesce(e.source_type, 'manual') as kind, sum(l.debit) as debit, sum(l.credit) as credit, count(distinct e.id) as entries
      from acc_journal_lines l join acc_journal_entries e on e.id = l.entry_id
     where e.status = 'Posted' and e.entry_date >= v_from and e.entry_date <= p_to
       and coalesce(e.source_type, '') not in ('opening_balance', 'opening_balance_reversal')
       and l.account_id in (v_out, v_in)
     group by l.account_id, coalesce(e.source_type, 'manual'))
  select jsonb_build_object(
    'output_account_movement', (select coalesce(sum(credit - debit), 0) from mv where account_id = v_out),
    'input_account_movement', (select coalesce(sum(debit - credit), 0) from mv where account_id = v_in),
    'output_from_sales_documents', (select coalesce(sum(credit - debit), 0) from mv where kind in ('invoice', 'invoice_reversal', 'invoice_credit_note', 'invoice_debit_note')),
    'input_from_purchase_documents', (select coalesce(sum(debit - credit), 0) from mv where kind in ('bill', 'bill_reversal', 'bill_credit_note', 'bill_debit_note')),
    'other_entries_net_credit', (select coalesce(sum(credit - debit), 0) from mv where kind not in ('invoice', 'invoice_reversal', 'invoice_credit_note', 'invoice_debit_note', 'bill', 'bill_reversal', 'bill_credit_note', 'bill_debit_note')),
    'other_entries', (select coalesce(sum(entries), 0) from mv where kind not in ('invoice', 'invoice_reversal', 'invoice_credit_note', 'invoice_debit_note', 'bill', 'bill_reversal', 'bill_credit_note', 'bill_debit_note')),
    'by_source', (select coalesce(jsonb_agg(jsonb_build_object('kind', kind, 'role', case when account_id = v_out then 'output_vat' else 'input_vat' end,
                                 'debit', debit, 'credit', credit, 'entries', entries) order by kind), '[]'::jsonb) from mv))
    into v_ledger;

  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'counted_from', v_from, 'cutover_date', v_c, 'available', true,
    'output_account', (select jsonb_build_object('account_code', account_code, 'name', name, 'name_ar', name_ar) from acc_chart_of_accounts where id = v_out),
    'input_account', (select jsonb_build_object('account_code', account_code, 'name', name, 'name_ar', name_ar) from acc_chart_of_accounts where id = v_in),
    'same_account', v_out is not null and v_out = v_in,
    'documents', v_docs, 'ledger', v_ledger);
end $$;

-- ------------------------------------------------------------------ cost centres
-- Imported ledger only: its lines carry the cost centre the old ERP recorded. Movement of the period (year-opening
-- entries left out), never after the cutover date. acc_journal_lines has no cost-centre column, so a native line
-- cannot be assigned to one; the result says so and how many native lines the period holds.
create or replace function acc_report_cost_centers(p_from date, p_to date) returns jsonb language plpgsql stable as $$
declare v_c date; v_rows jsonb; v_native bigint; v_defined bigint; v_to date;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select cutover_date into v_c from acc_settings order by updated_at limit 1;
  v_to := least(p_to, coalesce(v_c - 1, p_to));
  select coalesce(jsonb_agg(jsonb_build_object('number', x.num, 'name', x.name, 'debit', x.debit, 'credit', x.credit, 'net', x.debit - x.credit, 'lines', x.lines)
                            order by (x.num = '') desc, x.num), '[]'::jsonb)
    into v_rows
    from (select coalesce(l.cost_center_number, '') as num, max(l.cost_center_name) as name, sum(l.debit) as debit, sum(l.credit) as credit, count(*) as lines
            from public.acc_report_ledger_lines l
           where l.src = 'imported' and not l.is_opening and l.entry_date >= p_from and l.entry_date <= v_to
           group by coalesce(l.cost_center_number, '')) x;
  select count(*) into v_native from public.acc_report_ledger_lines l where l.src = 'native' and not l.is_opening and l.entry_date >= p_from and l.entry_date <= p_to;
  if to_regclass('public.acc_cost_centers') is not null then execute 'select count(*) from public.acc_cost_centers' into v_defined; end if;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'cutover_date', v_c, 'imported_to', case when v_to >= p_from then v_to end,
    'imported', v_rows,
    'native', jsonb_build_object('available', false, 'reason', 'NATIVE_LINES_HAVE_NO_COST_CENTRE', 'lines_in_period', v_native, 'cost_centres_defined', v_defined));
end $$;

create or replace function acc_report_cost_center_lines(p_number text, p_from date, p_to date) returns jsonb language plpgsql stable as $$
declare v_c date; v_lines jsonb; v_to date;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select cutover_date into v_c from acc_settings order by updated_at limit 1;
  v_to := least(p_to, coalesce(v_c - 1, p_to));
  select coalesce(jsonb_agg(jsonb_build_object('src', l.src, 'entry_key', l.entry_key, 'entry_date', l.entry_date, 'entry_no', l.entry_no, 'entry_kind', l.entry_kind,
           'account_code', l.account_code, 'account_name', l.account_name, 'description', coalesce(nullif(l.line_description, ''), l.entry_description),
           'debit', l.debit, 'credit', l.credit) order by l.entry_date, l.entry_order, l.entry_key, l.line_seq), '[]'::jsonb)
    into v_lines
    from public.acc_report_ledger_lines l
   where l.src = 'imported' and not l.is_opening and l.entry_date >= p_from and l.entry_date <= v_to
     and coalesce(l.cost_center_number, '') = coalesce(p_number, '');
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'number', coalesce(p_number, ''), 'lines', v_lines);
end $$;

-- ------------------------------------------------------------------ inventory: what the database holds
-- Reads, never computes a figure that is not there:
--   the ledger balance of the account mapped to the posting role 'inventory' (and of the accounts numbered below it),
--   on the native and on the combined basis; the same balance on the day before the cutover (the old ERP's last figure);
--   the Inventory application's stock rows as they stand now (quantity x average cost), with how many rows have stock
--   but no cost or a negative quantity; whether the old ERP's product balances were captured.
create or replace function acc_report_inventory(p_as_of date) returns jsonb language plpgsql stable as $$
declare v_c date; v_acc acc_chart_of_accounts%rowtype; v_native jsonb; v_combined jsonb; v_before jsonb; v_stock jsonb; v_source jsonb; v_err text;
begin
  if p_as_of is null then raise exception 'ACC:INVALID_DATE'; end if;
  select cutover_date into v_c from acc_settings order by updated_at limit 1;
  select c.* into v_acc from acc_posting_accounts p join acc_chart_of_accounts c on c.id = p.account_id where p.key = 'inventory';
  if v_acc.id is not null then
    select jsonb_build_object('own', coalesce(sum(s.debit - s.credit) filter (where s.account_code = v_acc.account_code), 0),
                              'with_accounts_below', coalesce(sum(s.debit - s.credit), 0), 'lines', count(*))
      into v_native from acc_report_scope_lines(p_as_of, p_as_of, 'native') s
     where s.account_code = v_acc.account_code or left(s.account_code, length(v_acc.account_code)) = v_acc.account_code;
    begin
      select jsonb_build_object('available', true, 'own', coalesce(sum(s.debit - s.credit) filter (where s.account_code = v_acc.account_code), 0),
                                'with_accounts_below', coalesce(sum(s.debit - s.credit), 0), 'lines', count(*))
        into v_combined from acc_report_scope_lines(p_as_of, p_as_of, 'combined') s
       where s.account_code = v_acc.account_code or left(s.account_code, length(v_acc.account_code)) = v_acc.account_code;
    exception when others then
      get stacked diagnostics v_err = message_text;
      v_combined := jsonb_build_object('available', false, 'reason', v_err);
    end;
    if v_c is not null then
      begin
        select jsonb_build_object('available', true, 'date', v_c - 1, 'own', coalesce(sum(s.debit - s.credit) filter (where s.account_code = v_acc.account_code), 0),
                                  'with_accounts_below', coalesce(sum(s.debit - s.credit), 0), 'lines', count(*))
          into v_before from acc_report_scope_lines(v_c - 1, v_c - 1, 'combined') s
         where s.account_code = v_acc.account_code or left(s.account_code, length(v_acc.account_code)) = v_acc.account_code;
      exception when others then
        get stacked diagnostics v_err = message_text;
        v_before := jsonb_build_object('available', false, 'date', v_c - 1, 'reason', v_err);
      end;
    end if;
  end if;

  if to_regclass('public.inv_stock') is not null then
    execute $q$
      select jsonb_build_object('available', true, 'rows', count(*), 'rows_with_stock', count(*) filter (where qty_on_hand <> 0),
               'rows_without_cost', count(*) filter (where qty_on_hand <> 0 and coalesce(avg_cost, 0) = 0),
               'rows_negative', count(*) filter (where qty_on_hand < 0),
               'value', coalesce(sum(qty_on_hand * coalesce(avg_cost, 0)), 0), 'last_updated', max(updated_at))
        from public.inv_stock $q$ into v_stock;
  else
    v_stock := jsonb_build_object('available', false, 'reason', 'INVENTORY_TABLES_MISSING');
  end if;

  if to_regclass('public.erp_smartlife_summaries') is not null then
    execute $q$
      select jsonb_build_object('captured', count(*) > 0,
               'records', coalesce(max(case when jsonb_typeof(payload->'records') = 'array' then jsonb_array_length(payload->'records') else 0 end), 0),
               'synced_at', max(synced_at))
        from public.erp_smartlife_summaries where tenant_id = 'alfarooque' and summary_key = 'product-balances' $q$ into v_source;
  else
    v_source := jsonb_build_object('captured', false, 'records', 0, 'synced_at', null);
  end if;

  return jsonb_build_object('as_of', p_as_of, 'cutover_date', v_c,
    'account', case when v_acc.id is null then null else jsonb_build_object('account_code', v_acc.account_code, 'name', v_acc.name, 'name_ar', v_acc.name_ar) end,
    'ledger_native', v_native, 'ledger_combined', v_combined, 'ledger_before_cutover', v_before,
    'stock_now', v_stock, 'source_product_balances', v_source);
end $$;

-- ------------------------------------------------------------------ one entry with the document behind it
create or replace function acc_report_entry(p_src text, p_entry_key text) returns jsonb language plpgsql stable as $$
declare v_head jsonb; v_lines jsonb; v_doc jsonb; v_e acc_journal_entries%rowtype; v_s record; v_id uuid;
begin
  if p_src = 'native' then
    begin v_id := p_entry_key::uuid; exception when others then raise exception 'ACC:ENTRY_NOT_FOUND'; end;
    select * into v_e from acc_journal_entries where id = v_id;
    if not found then raise exception 'ACC:ENTRY_NOT_FOUND'; end if;
    v_head := jsonb_build_object('src', 'native', 'entry_key', v_e.id, 'entry_no', v_e.journal_number, 'entry_date', v_e.entry_date, 'description', v_e.description,
      'reference', v_e.reference, 'entry_kind', coalesce(v_e.source_type, 'manual'), 'status', v_e.status, 'total_debit', v_e.total_debit, 'total_credit', v_e.total_credit,
      'reverses_entry_key', v_e.reverses_entry_id, 'posted_at', v_e.posted_at);
    select coalesce(jsonb_agg(jsonb_build_object('account_code', c.account_code, 'account_name', c.name, 'account_name_ar', c.name_ar, 'description', l.description,
             'debit', l.debit, 'credit', l.credit) order by (l.debit = 0), c.account_code, l.id), '[]'::jsonb)
      into v_lines from acc_journal_lines l join acc_chart_of_accounts c on c.id = l.account_id where l.entry_id = v_e.id;
    v_doc := case
      when v_e.source_type in ('invoice', 'invoice_reversal') then
        (select jsonb_build_object('kind', 'invoice', 'id', i.id, 'number', i.invoice_number, 'party', i.customer_name) from acc_invoices i where i.id = v_e.source_id)
      when v_e.source_type in ('bill', 'bill_reversal') then
        (select jsonb_build_object('kind', 'bill', 'id', b.id, 'number', b.bill_number, 'party', b.vendor_name) from acc_bills b where b.id = v_e.source_id)
      when v_e.source_type in ('invoice_credit_note', 'invoice_debit_note', 'bill_credit_note', 'bill_debit_note') then
        (select jsonb_build_object('kind', case when n.invoice_id is not null then 'invoice' else 'bill' end, 'id', coalesce(n.invoice_id, n.bill_id),
                                   'number', n.note_number, 'note', true) from acc_adjustment_notes n where n.id = v_e.source_id)
      when v_e.source_type in ('payment', 'refund', 'payment_reversal') then
        (select jsonb_build_object('kind', 'payment', 'id', p.id, 'number', p.payment_number, 'party', p.party_name,
                  'documents', (select coalesce(jsonb_agg(jsonb_build_object(
                                   'kind', case when a.invoice_id is not null then 'invoice' when a.bill_id is not null then 'bill' else 'imported' end,
                                   'id', coalesce(a.invoice_id, a.bill_id), 'record_type', a.source_record_type, 'external_id', a.source_external_id, 'amount', a.amount)), '[]'::jsonb)
                                  from acc_payment_allocations a where a.payment_id = p.id))
           from acc_payments p where p.id = v_e.source_id)
      when v_e.source_type in ('opening_balance', 'opening_balance_reversal') then jsonb_build_object('kind', 'opening_balance', 'id', v_e.source_id)
      else null end;
  elsif p_src = 'imported' then
    select e.entry_id, e.entry_number, e.entry_date, e.entry_type, e.description, e.reference_number, e.related_id, e.fiscal_year into v_s
      from erp_smartlife_journal_entries e
     where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.entry_id = p_entry_key and e.posting_status is distinct from 'unposted';
    if not found then raise exception 'ACC:ENTRY_NOT_FOUND'; end if;
    v_head := jsonb_build_object('src', 'imported', 'entry_key', v_s.entry_id, 'entry_no', v_s.entry_number, 'entry_date', v_s.entry_date, 'description', v_s.description,
      'reference', v_s.reference_number, 'entry_kind', coalesce(v_s.entry_type, 'unknown'), 'status', 'Posted', 'fiscal_year', v_s.fiscal_year);
    select coalesce(jsonb_agg(jsonb_build_object('account_code', l.account_number, 'account_name', l.account_name, 'description', l.statement,
             'cost_center', l.cost_center_name, 'debit', case when l.side = 'debit' then l.value else 0 end, 'credit', case when l.side = 'credit' then l.value else 0 end)
             order by l.line_index), '[]'::jsonb)
      into v_lines from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.entry_id = v_s.entry_id;
    -- The document is named only when both the old ERP's link and its reference agree on one imported document.
    v_doc := case
      when v_s.entry_type in ('receipt', 'catch_receipt') then jsonb_build_object('kind', 'imported_voucher', 'entry_id', v_s.entry_id)
      when v_s.entry_type in ('sales', 'purchases') then
        (select jsonb_build_object('kind', 'imported', 'record_type', r.record_type, 'external_id', r.external_id, 'number', r.source_reference, 'party', r.party_name)
           from erp_financial_source_records r
          where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife' and r.external_id = v_s.related_id and r.source_reference = v_s.reference_number
            and r.record_type = case v_s.entry_type when 'sales' then 'sales_invoice' else 'purchase_invoice' end
          limit 1)
      else null end;
  else
    raise exception 'ACC:ENTRY_NOT_FOUND';
  end if;
  return jsonb_build_object('entry', v_head, 'lines', v_lines, 'document', v_doc);
end $$;

-- ------------------------------------------------------------------ access
-- Only the server (service role) may read the view or call these functions.
do $$
declare r text; f text;
begin
  execute 'revoke all on public.acc_report_ledger_lines from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.acc_report_ledger_lines from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then execute 'grant select on public.acc_report_ledger_lines to service_role'; end if;
  foreach f in array array[
    'acc_report_window(date,date,text)', 'acc_report_scope_lines(date,date,text)', 'acc_report_trial_balance(date,date,text)',
    'acc_report_account_ledger(text,date,date,text)', 'acc_report_journal(date,date)', 'acc_report_cash_flow(date,date,text,text)',
    'acc_report_cash_flow_lines(date,date,text,text,text)', 'acc_report_payments(date,date,text)', 'acc_report_aging(text,date)',
    'acc_report_vat_check(date,date)', 'acc_report_cost_centers(date,date)', 'acc_report_cost_center_lines(text,date,date)',
    'acc_report_inventory(date)', 'acc_report_entry(text,text)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

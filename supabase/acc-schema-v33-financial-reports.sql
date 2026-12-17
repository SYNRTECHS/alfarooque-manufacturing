-- Accounting v33: one ledger-report engine for the financial reports (trial balance, financial position, income
-- statement), the fiscal-year closing with approval and audited reopen, and products balances with the stock card.
--
-- Additive and re-runnable. Run after v05-v28 and erp-schema-v02 (it reads acc_report_window of v23 and the journal
-- writer acc_post_journal_by_account of v18). After applying on Supabase, re-run acc-schema-v20-function-grants.sql
-- (the access block at the end of this file already does the same for the objects below).
--
-- What it adds
--   acc_fr_account_classes         statement section and party (customer / supplier) per heading of the chart. Seeded
--                                  from the old ERP's top headings when they exist; editable; nothing else is written.
--   acc_fr_ledger_lines            view: every POSTED line of both ledgers with branch and cost centre.
--   acc_fr_scope_lines             the lines a report over [from, to] uses (the v23 window rule), marked opening /
--                                  movement / closing (a native year-end closing entry dated inside the period).
--   acc_fr_accounts                the chart as a tree: level, path, section, party; imported numbers not in the chart.
--   acc_fr_trial_balance           the engine: per account own and rolled figures, totals without double counting,
--                                  and the debit = credit proof over the complete unfiltered ledger of the window.
--   acc_fr_opening_check           a fiscal year's opening entry against the closing of the year before, per account.
--   acc_fr_dimensions              branches, cost centres, fiscal years, chart depth, product filters.
--   acc_fy_closings, acc_fy_closing_audit   year-end closing: preview, approval (posts one entry), audited reopen.
--   acc_fy_close_preview / acc_fy_close_approve / acc_fy_reopen / acc_fy_closings_list
--   acc_source_stock_movements     the old ERP's stock movement log, imported later from the capture files.
--   acc_fr_stock_movements         every stock movement of a product: native, captured, or (until the capture is
--                                  imported) the item lines of the imported purchase and sales documents.
--   acc_fr_product_balances        opening, in, out, current, unit / average cost, stock and selling value per product.
--   acc_fr_stock_card              one product's movements with running balance and moving average cost.
--
-- Rules
--   Ledger: posted entries only; the imported ledger before the cutover date and the native ledger on and after it
--     (acc_report_window, 'combined' basis). A fiscal year's opening is the old ERP's opening entry of that year plus the
--     year's movement before the first day; acc_fr_opening_check proves that entry equals the previous year's closing.
--   A range is read within one fiscal year of the imported ledger (ACC:RANGE_SPANS_FISCAL_YEARS), as in v23.
--   Filters by branch or cost centre select lines; such a subset is not forced to balance. The proof of debit = credit is
--     always computed on the complete, unfiltered ledger of the window.
--   Totals add each account's own figures once; a heading's row shows the sum of the accounts below it and is never
--     added to the totals.
--   A native entry of source type 'year_end_close' (or its reversal) dated inside the period is reported apart and left
--     out of the period movement, so the income statement of the year it closes still shows the year.
--   Products: rows of the old ERP before the cutover date, native rows on and after it (all rows when there is no date).
--     Purchases, sales and their returns come from the imported documents' item lines; the captured log supplies the
--     other operations (stock issues, stock receipts, transfers between warehouses). Captured rows that repeat a
--     document (SmartLife's returns report) are kept but marked document_backed and never counted twice. Until the
--     captured log is imported the answer says that issues, receipts and transfers are missing.
--
-- Rollback
--   drop function if exists acc_fr_stock_card(uuid, date, date, text), acc_fr_product_balances(date, date, jsonb),
--     acc_fr_stock_movements(uuid), acc_fy_closings_list(), acc_fy_reopen(integer, text, uuid),
--     acc_fy_close_approve(integer, text, text, text, uuid), acc_fy_close_preview(integer, text), acc_fy_year_bounds(integer),
--     acc_fr_dimensions(), acc_fr_opening_check(date), acc_fr_trial_balance(date, date, jsonb), acc_fr_accounts(),
--     acc_fr_scope_lines(date, date);
--   drop view if exists acc_fr_ledger_lines;
--   drop table if exists acc_fy_closing_audit, acc_fy_closings, acc_source_stock_movements, acc_fr_account_classes;
--   (acc_fy_closings rows point at posted journal entries; reopen them first.)

begin;

-- ------------------------------------------------------------------ statement sections and parties per heading
create table if not exists acc_fr_account_classes (
  heading_code text primary key,
  section      text check (section in ('assets', 'liabilities', 'equity', 'sales', 'sales_returns', 'sales_discounts',
                                       'cost_of_sales', 'purchase_returns', 'purchase_discounts', 'inventory_adjustments',
                                       'ga_expenses', 'selling_expenses', 'other_expenses', 'other_income')),
  party        text check (party in ('customer', 'supplier')),
  note         text,
  updated_at   timestamptz not null default now(),
  updated_by   uuid,
  check (section is not null or party is not null)
);
alter table acc_fr_account_classes enable row level security;
comment on table acc_fr_account_classes is
  'v33: report section (and customer / supplier party) of a heading of the chart; an account takes the nearest heading above it (or itself). Presentation only: account types are not changed. Accounts below no mapped heading fall back to their account type.';

-- The old ERP's top headings (SmartLife, imported 2026-12-13) and what each one is on its own statements. Only headings
-- that exist are inserted, and an existing row is never overwritten.
insert into acc_fr_account_classes (heading_code, section, note)
select v.code, v.section, v.note
  from (values
    ('101', 'assets', 'SmartLife heading: fixed assets'), ('102', 'assets', 'SmartLife heading: current assets'),
    ('103', 'assets', 'SmartLife heading: cash and banks'),
    ('201', 'equity', 'SmartLife heading: equity and capital'),
    ('202', 'liabilities', 'SmartLife heading: non-current liabilities (SmartLife also files accumulated depreciation and provisions here)'),
    ('203', 'liabilities', 'SmartLife heading: current liabilities'),
    ('301', 'cost_of_sales', 'SmartLife type Cost of goods sold: purchases / cost of sales'),
    ('302', 'purchase_returns', 'SmartLife type Cost of goods sold: purchase returns'),
    ('303', 'purchase_discounts', 'SmartLife type Cost of goods sold: discount received'),
    ('304', 'inventory_adjustments', 'SmartLife type Cost of goods sold: stock adjustments'),
    ('401', 'sales', 'SmartLife type Net Sales: sales'), ('402', 'sales_returns', 'SmartLife type Net Sales: sales returns'),
    ('403', 'sales_discounts', 'SmartLife type Net Sales: discount allowed'),
    ('501', 'ga_expenses', 'SmartLife heading: general and administrative expenses'),
    ('502', 'selling_expenses', 'SmartLife heading: selling and marketing expenses'),
    ('503', 'other_expenses', 'SmartLife heading: other expenses'),
    ('601', 'other_income', 'SmartLife type Income'), ('602', 'other_income', 'SmartLife type Income: additional charges')
  ) as v(code, section, note)
 where exists (select 1 from acc_chart_of_accounts c where c.account_code = v.code)
on conflict (heading_code) do nothing;

-- Customer and supplier headings: the headings whose accounts the imported documents name as the party account, and
-- the old ERP's customers heading.
insert into acc_fr_account_classes (heading_code, party, note)
select distinct p.account_code, case when r.record_type = 'sales_invoice' then 'customer' else 'supplier' end,
       'Parent heading of the party accounts named by imported ' || r.record_type || ' records'
  from erp_financial_source_records r
  join acc_chart_of_accounts c on c.account_code = r.raw_payload->>'account_num'
  join acc_chart_of_accounts p on p.id = c.parent_id
 where r.record_type in ('sales_invoice', 'purchase_invoice') and not coalesce(p.is_postable, false)
on conflict (heading_code) do update set party = coalesce(acc_fr_account_classes.party, excluded.party);
insert into acc_fr_account_classes (heading_code, party, note)
select c.account_code, 'customer', 'SmartLife heading: customers'
  from acc_chart_of_accounts c where c.account_code = '10201' and c.name like '%العملاء%'
on conflict (heading_code) do update set party = coalesce(acc_fr_account_classes.party, excluded.party);

-- ------------------------------------------------------------------ both ledgers, posted lines, with branch and cost centre
create or replace view public.acc_fr_ledger_lines
with (security_invoker = true) as
select 'native'::text as src, e.id::text as entry_key, e.entry_date, e.journal_number as entry_no,
       coalesce(e.source_type, 'manual') as entry_kind,
       coalesce(e.source_type, '') in ('opening_balance', 'opening_balance_reversal') as is_opening,
       coalesce(e.source_type, '') in ('year_end_close', 'year_end_close_reversal') as is_closing,
       e.reference, e.description as entry_description, e.source_id::text as source_ref,
       c.account_code, c.name as account_name, l.description as line_description,
       l.debit::numeric as debit, l.credit::numeric as credit,
       null::text as branch_id, null::text as cost_center_number, null::text as cost_center_name,
       extract(epoch from e.created_at)::numeric as entry_order, l.id::text as line_key
  from public.acc_journal_lines l
  join public.acc_journal_entries e on e.id = l.entry_id
  join public.acc_chart_of_accounts c on c.id = l.account_id
 where e.status = 'Posted'
union all
select 'imported'::text, e.entry_id, e.entry_date, e.entry_number,
       coalesce(e.entry_type, 'unknown'), coalesce(e.entry_type = 'open_dailymove', false), false,
       e.reference_number, e.description, e.related_id,
       coalesce(l.account_number, ''), l.account_name, l.statement,
       case when l.side = 'debit' then l.value else 0 end, case when l.side = 'credit' then l.value else 0 end,
       coalesce(nullif(btrim(l.branch_id), ''), nullif(btrim(e.branch_id), '')),
       nullif(nullif(btrim(l.cost_center_number), ''), '0'), l.cost_center_name,
       e.entry_seq::numeric, l.id::text
  from public.erp_smartlife_journal_lines l
  join public.erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
 where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
   and e.posting_status is distinct from 'unposted';

comment on view public.acc_fr_ledger_lines is
  'v33: posted ledger lines of the native books and of the imported SmartLife ledger copy, with branch and cost centre. Read through acc_fr_scope_lines, which applies the cutover rule.';

-- ------------------------------------------------------------------ the lines of a window (rule of acc_report_window)
create or replace function acc_fr_scope_lines(p_from date, p_to date)
returns table (bucket text, src text, entry_key text, entry_date date, entry_no text, entry_kind text, is_opening boolean,
               reference text, entry_description text, source_ref text, account_code text, account_name text,
               line_description text, debit numeric, credit numeric, branch_id text, cost_center_number text,
               cost_center_name text, entry_order numeric, line_key text)
language sql stable as $$
  with w as (select acc_report_window(p_from, p_to, 'combined') as j),
  v as (select (j->>'imp_open_from')::date as iof, (j->>'imp_open_to')::date as iot,
               (j->>'imp_from')::date as ifr, (j->>'imp_split')::date as isp, (j->>'imp_to')::date as ito,
               (j->>'nat_from')::date as nfr, (j->>'nat_split')::date as nsp, (j->>'nat_to')::date as nto
          from w)
  select case
           when l.src = 'native' then case when l.entry_date < v.nsp then 'opening' when l.is_closing then 'closing' else 'movement' end
           when l.is_opening or l.entry_date < v.isp then 'opening'
           else 'movement' end,
         l.src, l.entry_key, l.entry_date, l.entry_no, l.entry_kind, l.is_opening, l.reference, l.entry_description, l.source_ref,
         l.account_code, l.account_name, l.line_description, l.debit, l.credit, l.branch_id, l.cost_center_number,
         l.cost_center_name, l.entry_order, l.line_key
    from public.acc_fr_ledger_lines l cross join v
   where (l.src = 'native' and l.entry_date >= v.nfr and l.entry_date < v.nto and not l.is_opening)
      or (l.src = 'imported'
          and ((l.is_opening and l.entry_date >= v.iof and l.entry_date < v.iot)
            or (not l.is_opening and l.entry_date >= v.ifr and l.entry_date < v.ito)));
$$;

-- ------------------------------------------------------------------ the chart as a tree
create or replace function acc_fr_accounts()
returns table (account_code text, account_id uuid, name text, name_ar text, account_type text, parent_code text, level integer,
               path text[], is_postable boolean, is_active boolean, in_chart boolean, section text, section_source text, party text)
language sql stable as $$
  with recursive t as (
    select c.id, c.account_code, 1 as level, array[c.account_code] as path
      from acc_chart_of_accounts c
     where c.parent_id is null or not exists (select 1 from acc_chart_of_accounts p where p.id = c.parent_id)
    union all
    select c.id, c.account_code, t.level + 1, t.path || c.account_code
      from acc_chart_of_accounts c join t on c.parent_id = t.id
     where t.level < 40 and not (c.account_code = any(t.path))
  ),
  charted as (
    select c.account_code, c.id as account_id, c.name, c.name_ar, c.account_type, p.account_code as parent_code, t.level, t.path,
           coalesce(c.is_postable, true) as is_postable, coalesce(c.is_active, true) as is_active, true as in_chart,
           (select k.section from unnest(t.path) with ordinality u(code, ord) join acc_fr_account_classes k on k.heading_code = u.code
             where k.section is not null order by u.ord desc limit 1) as mapped,
           (select k.party from unnest(t.path) with ordinality u(code, ord) join acc_fr_account_classes k on k.heading_code = u.code
             where k.party is not null order by u.ord desc limit 1) as party
      from t join acc_chart_of_accounts c on c.id = t.id left join acc_chart_of_accounts p on p.id = c.parent_id
  ),
  ledger_only as (
    select l.account_number as account_code, max(l.account_name) as name
      from erp_smartlife_journal_lines l
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and coalesce(l.account_number, '') <> ''
       and not exists (select 1 from acc_chart_of_accounts c where c.account_code = l.account_number)
     group by l.account_number
  ),
  resolved as (
    select account_code, account_id, name, name_ar, account_type, parent_code, level, path, is_postable, is_active, in_chart,
           coalesce(mapped, case account_type when 'Asset' then 'assets' when 'Liability' then 'liabilities' when 'Equity' then 'equity'
                                              when 'Revenue' then 'other_income' when 'Expense' then 'other_expenses' end, 'unclassified') as section,
           case when mapped is not null then 'heading' when account_type is not null then 'type' else 'none' end as section_source,
           party
      from charted
  )
  select * from resolved
  union all
  -- An imported account number missing from the chart sits under the longest chart number it starts with (the old
  -- ERP's numbers are hierarchical), and takes that heading's section and party; with no such heading it stays
  -- unclassified at level 1.
  select o.account_code, null, coalesce(o.name, ''), null, null, h.account_code, coalesce(h.level + 1, 1),
         coalesce(h.path, array[]::text[]) || o.account_code, true, true, false,
         coalesce(h.section, 'unclassified'), case when h.account_code is null then 'none' else 'prefix' end, h.party
    from ledger_only o
    left join lateral (select r.* from resolved r where o.account_code like r.account_code || '%' and not r.is_postable
                        order by length(r.account_code) desc limit 1) h on true;
$$;

-- ------------------------------------------------------------------ the engine: trial balance
-- p_filters: {branch, cost_center, account_type ('Asset'|'Liability'|'Equity'|'Revenue'|'Expense'|'untyped'), search,
--             party ('customer'|'supplier'), include_zero (true|false)}
create or replace function acc_fr_trial_balance(p_from date, p_to date, p_filters jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable as $$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_branch text := nullif(btrim(coalesce(f->>'branch', '')), '');
  v_cc text := nullif(btrim(coalesce(f->>'cost_center', '')), '');
  v_type text := nullif(btrim(coalesce(f->>'account_type', '')), '');
  v_search text := nullif(btrim(coalesce(f->>'search', '')), '');
  v_party text := nullif(btrim(coalesce(f->>'party', '')), '');
  v_zero boolean := lower(coalesce(f->>'include_zero', '')) in ('true', '1', 'yes');
  v_w jsonb; v_rows jsonb; v_totals jsonb; v_check jsonb; v_closing jsonb; v_warn jsonb := '[]'::jsonb; v_fs date; v_max integer;
begin
  if v_type is not null and v_type not in ('Asset', 'Liability', 'Equity', 'Revenue', 'Expense', 'untyped') then raise exception 'ACC:INVALID_FILTER'; end if;
  if v_party is not null and v_party not in ('customer', 'supplier') then raise exception 'ACC:INVALID_FILTER'; end if;
  if length(coalesce(v_search, '')) > 100 then raise exception 'ACC:INVALID_FILTER'; end if;
  v_w := acc_report_window(p_from, p_to, 'combined');

  with s as (select * from acc_fr_scope_lines(p_from, p_to)),
  chk as (
    select coalesce(sum(s.debit) filter (where s.bucket = 'opening'), 0) as od, coalesce(sum(s.credit) filter (where s.bucket = 'opening'), 0) as oc,
           coalesce(sum(s.debit) filter (where s.bucket = 'movement'), 0) as md, coalesce(sum(s.credit) filter (where s.bucket = 'movement'), 0) as mc,
           coalesce(sum(s.debit) filter (where s.bucket = 'closing'), 0) as cd, coalesce(sum(s.credit) filter (where s.bucket = 'closing'), 0) as cc,
           count(*) filter (where s.bucket in ('opening', 'movement')) as n
      from s)
  select jsonb_build_object(
           'opening_debit', round(od, 4), 'opening_credit', round(oc, 4), 'movement_debit', round(md, 4), 'movement_credit', round(mc, 4),
           'total_debit', round(od + md, 4), 'total_credit', round(oc + mc, 4), 'difference', round(od + md - oc - mc, 8),
           'balanced', abs(od + md - oc - mc) < 0.00005 and abs(od - oc) < 0.00005 and abs(md - mc) < 0.00005, 'lines', n),
         jsonb_build_object('debit', round(cd, 4), 'credit', round(cc, 4))
    into v_check, v_closing
    from chk;

  with own as (
    select s.account_code, max(s.account_name) as line_name,
           coalesce(sum(s.debit - s.credit) filter (where s.bucket = 'opening'), 0) as opening,
           coalesce(sum(s.debit) filter (where s.bucket = 'movement'), 0) as debit,
           coalesce(sum(s.credit) filter (where s.bucket = 'movement'), 0) as credit
      from acc_fr_scope_lines(p_from, p_to) s
     where s.bucket in ('opening', 'movement')
       and (v_branch is null or s.branch_id = v_branch) and (v_cc is null or s.cost_center_number = v_cc)
     group by s.account_code),
  acc as (
    select a.*, coalesce(o.opening, 0) as opening, coalesce(o.debit, 0) as debit, coalesce(o.credit, 0) as credit
      from acc_fr_accounts() a left join own o on o.account_code = a.account_code),
  hits as (
    select array_agg(a.account_code) as codes from acc a
     where v_search is not null and (a.account_code ilike '%' || v_search || '%' or a.name ilike '%' || v_search || '%'
                                     or coalesce(a.name_ar, '') ilike '%' || v_search || '%')),
  m as (
    select a.* from acc a, hits
     where (v_type is null or coalesce(a.account_type, 'untyped') = v_type)
       and (v_party is null or a.party = v_party)
       and (v_search is null or a.path && coalesce(hits.codes, array[]::text[]))
       and (v_zero or a.opening <> 0 or a.debit <> 0 or a.credit <> 0)),
  up as (
    select u.code as account_code, sum(m.opening) as opening, sum(m.debit) as debit, sum(m.credit) as credit, count(*) as accounts
      from m cross join lateral unnest(m.path) as u(code)
     group by u.code),
  shaped as (
    select a.account_code, a.account_id, a.name, a.name_ar, a.account_type, a.parent_code, a.level, a.is_postable, a.in_chart,
           a.section, a.section_source, a.party,
           exists (select 1 from m where m.account_code = a.account_code) as matched,
           a.opening as own_opening, a.debit as own_debit, a.credit as own_credit,
           u.opening, u.debit, u.credit, u.opening + u.debit - u.credit as closing, u.accounts
      from up u join acc a on a.account_code = u.account_code)
  select coalesce(jsonb_agg(jsonb_build_object(
           'account_code', s.account_code, 'account_id', s.account_id, 'name', s.name, 'name_ar', s.name_ar,
           'account_type', s.account_type, 'parent_code', s.parent_code, 'level', s.level, 'is_postable', s.is_postable,
           'in_chart', s.in_chart, 'section', s.section, 'section_source', s.section_source, 'party', s.party, 'matched', s.matched,
           'has_children', exists (select 1 from shaped c where c.parent_code = s.account_code),
           'accounts', s.accounts,
           'own_opening', round(s.own_opening, 4), 'own_debit', round(s.own_debit, 4), 'own_credit', round(s.own_credit, 4),
           'own_closing', round(s.own_opening + s.own_debit - s.own_credit, 4),
           'opening', round(s.opening, 4), 'opening_debit', round(greatest(s.opening, 0), 4), 'opening_credit', round(greatest(-s.opening, 0), 4),
           'debit', round(s.debit, 4), 'credit', round(s.credit, 4),
           'closing_debit', round(greatest(s.closing, 0), 4), 'closing_credit', round(greatest(-s.closing, 0), 4),
           'net', round(s.closing, 4))
           order by s.account_code collate "C"), '[]'::jsonb),
         (select jsonb_build_object(
            'accounts', count(*),
            'opening_debit', round(coalesce(sum(greatest(m.opening, 0)), 0), 4), 'opening_credit', round(coalesce(sum(greatest(-m.opening, 0)), 0), 4),
            'debit', round(coalesce(sum(m.debit), 0), 4), 'credit', round(coalesce(sum(m.credit), 0), 4),
            'closing_debit', round(coalesce(sum(greatest(m.opening + m.debit - m.credit, 0)), 0), 4),
            'closing_credit', round(coalesce(sum(greatest(-(m.opening + m.debit - m.credit), 0)), 0), 4),
            'net', round(coalesce(sum(m.opening + m.debit - m.credit), 0), 4)) from m)
    into v_rows, v_totals
    from shaped s;

  v_fs := (v_w->>'fiscal_year_start')::date;
  if v_fs is not null
     and not exists (select 1 from erp_smartlife_journal_entries e where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife'
                       and e.entry_type = 'open_dailymove' and e.posting_status is distinct from 'unposted'
                       and e.entry_date >= v_fs and e.entry_date < (v_fs + interval '1 year')::date)
     and exists (select 1 from erp_smartlife_journal_entries e where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife' and e.entry_date < v_fs) then
    v_warn := v_warn || jsonb_build_array('OPENING_ENTRY_MISSING');
  end if;
  if v_cc is not null and exists (select 1 from acc_fr_scope_lines(p_from, p_to) s where s.src = 'native') then
    v_warn := v_warn || jsonb_build_array('NATIVE_LINES_HAVE_NO_COST_CENTER');
  end if;
  if v_branch is not null and exists (select 1 from acc_fr_scope_lines(p_from, p_to) s where s.src = 'native') then
    v_warn := v_warn || jsonb_build_array('NATIVE_LINES_HAVE_NO_BRANCH');
  end if;
  select coalesce(max(level), 0) into v_max from acc_fr_accounts();

  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'scope', v_w, 'cutover_date', v_w->'cutover_date',
    'fiscal_year_start', v_w->'fiscal_year_start',
    'filters', jsonb_build_object('branch', v_branch, 'cost_center', v_cc, 'account_type', v_type, 'search', v_search, 'party', v_party, 'include_zero', v_zero),
    'rows', v_rows, 'totals', v_totals, 'ledger_check', v_check, 'closing_entries', v_closing, 'max_level', v_max, 'warnings', v_warn);
end $$;

-- ------------------------------------------------------------------ is a year's opening entry the closing of the year before?
-- For the fiscal year starting p_year_start: per account, the old ERP's opening entry of that year against the closing
-- balance of the previous year computed from that year's own lines (its opening entry plus its posted movement).
-- Balance-sheet accounts must carry over unchanged; revenue and expense accounts close into one equity account.
create or replace function acc_fr_opening_check(p_year_start date) returns jsonb language plpgsql stable as $$
declare v_prev date; v_rows jsonb; v_sum jsonb;
begin
  if p_year_start is null then raise exception 'ACC:INVALID_DATE'; end if;
  v_prev := (p_year_start - interval '1 year')::date;
  with l as (
    select x.account_code, x.is_opening, x.entry_date, x.debit - x.credit as net
      from acc_fr_ledger_lines x where x.src = 'imported' and x.entry_date >= v_prev and x.entry_date < (p_year_start + interval '1 year')::date),
  prev as (select account_code, sum(net) as net from l where entry_date < p_year_start and (not is_opening or entry_date >= v_prev) group by 1),
  open as (select account_code, sum(net) as net from l where entry_date >= p_year_start and is_opening group by 1),
  j as (select coalesce(p.account_code, o.account_code) as account_code, coalesce(p.net, 0) as closing_before, coalesce(o.net, 0) as opening
          from prev p full join open o on o.account_code = p.account_code),
  k as (select j.*, coalesce(a.section, 'unclassified') as section from j left join acc_fr_accounts() a on a.account_code = j.account_code)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', account_code, 'section', section, 'closing_before', round(closing_before, 4),
           'opening', round(opening, 4), 'difference', round(opening - closing_before, 4)) order by account_code collate "C")
           filter (where abs(opening - closing_before) >= 0.00005), '[]'::jsonb),
         jsonb_build_object(
           'balance_sheet_difference', round(coalesce(sum(opening - closing_before) filter (where section in ('assets', 'liabilities', 'equity', 'unclassified')), 0), 4),
           'result_closed', round(coalesce(sum(closing_before) filter (where section not in ('assets', 'liabilities', 'equity', 'unclassified')), 0), 4),
           'result_left_open', round(coalesce(sum(opening) filter (where section not in ('assets', 'liabilities', 'equity', 'unclassified')), 0), 4),
           'accounts_carried', count(*) filter (where section in ('assets', 'liabilities', 'equity', 'unclassified') and abs(opening - closing_before) < 0.00005 and (opening <> 0 or closing_before <> 0)),
           'accounts_differing', count(*) filter (where abs(opening - closing_before) >= 0.00005))
    into v_rows, v_sum
    from k;
  return jsonb_build_object('year_start', p_year_start, 'previous_year_start', v_prev,
    'has_opening_entry', exists (select 1 from acc_fr_ledger_lines x where x.src = 'imported' and x.is_opening and x.entry_date >= p_year_start and x.entry_date < (p_year_start + interval '1 year')::date),
    'summary', v_sum, 'differences', v_rows);
end $$;

-- ------------------------------------------------------------------ filter values
create or replace function acc_fr_dimensions() returns jsonb language plpgsql stable as $$
declare v jsonb;
begin
  select jsonb_build_object(
    'branches', coalesce((
      select jsonb_agg(jsonb_build_object('id', b.branch_id, 'name', (select max(e.branch_name) from erp_smartlife_journal_entries e
                                                                      where e.branch_id = b.branch_id and coalesce(e.branch_name, '') <> ''),
                                          'lines', b.n) order by b.branch_id)
        from (select l.branch_id, count(*) as n from acc_fr_ledger_lines l where l.branch_id is not null group by l.branch_id) b), '[]'::jsonb),
    'cost_centers', coalesce((
      select jsonb_agg(jsonb_build_object('number', c.cost_center_number, 'name', c.name, 'lines', c.n) order by c.cost_center_number collate "C")
        from (select l.cost_center_number, max(l.cost_center_name) as name, count(*) as n from acc_fr_ledger_lines l
               where l.cost_center_number is not null group by l.cost_center_number) c), '[]'::jsonb),
    'fiscal_years', coalesce((
      select jsonb_agg(jsonb_build_object('year_start', y.ys, 'first_date', y.f, 'last_date', y.t, 'entries', y.n) order by y.ys)
        from (select acc_fiscal_year_start(d.entry_date) as ys, min(d.entry_date) as f, max(d.entry_date) as t, sum(d.n) as n
                from (select l.entry_date, count(distinct l.src || ':' || l.entry_key) as n from acc_fr_ledger_lines l group by l.entry_date) d
               group by 1) y), '[]'::jsonb),
    'max_level', (select coalesce(max(level), 0) from acc_fr_accounts()),
    'equity_accounts', coalesce((select jsonb_agg(jsonb_build_object('account_code', a.account_code, 'name', a.name, 'name_ar', a.name_ar) order by a.account_code collate "C")
                                   from acc_fr_accounts() a where a.section = 'equity' and a.is_postable and a.in_chart and a.is_active), '[]'::jsonb),
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1),
    'fiscal_year_start', coalesce(nullif((select fiscal_year_start from acc_settings limit 1), ''), '01-01'))
    into v;
  return v;
end $$;

-- ------------------------------------------------------------------ fiscal-year closing
create table if not exists acc_fy_closings (
  id                uuid primary key default gen_random_uuid(),
  fiscal_year       integer not null,
  year_start        date not null,
  year_end          date not null,
  equity_account_id uuid not null references acc_chart_of_accounts(id),
  status            text not null check (status in ('posted', 'reopened')),
  preview_hash      text not null,
  net_result        numeric(16,4) not null,
  lines             jsonb not null,
  entry_id          uuid not null references acc_journal_entries(id),
  reopen_entry_id   uuid references acc_journal_entries(id),
  approved_by       uuid not null,
  approved_at       timestamptz not null default now(),
  approval_note     text,
  reopened_by       uuid,
  reopened_at       timestamptz,
  reopen_reason     text,
  check (status = 'posted' or (reopen_entry_id is not null and reopened_by is not null and nullif(btrim(reopen_reason), '') is not null))
);
create unique index if not exists acc_fy_closings_one_posted on acc_fy_closings (fiscal_year) where status = 'posted';
create table if not exists acc_fy_closing_audit (
  id          uuid primary key default gen_random_uuid(),
  closing_id  uuid references acc_fy_closings(id),
  fiscal_year integer not null,
  action      text not null check (action in ('approve', 'reopen')),
  actor       uuid not null,
  detail      jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
alter table acc_fy_closings enable row level security;
alter table acc_fy_closing_audit enable row level security;

create or replace function acc_fy_year_bounds(p_fiscal_year integer) returns jsonb language plpgsql stable as $$
declare v_mmdd text; v_start date;
begin
  if p_fiscal_year is null or p_fiscal_year < 1900 or p_fiscal_year > 2200 then raise exception 'ACC:INVALID_FISCAL_YEAR'; end if;
  v_mmdd := coalesce(nullif((select fiscal_year_start from acc_settings limit 1), ''), '01-01');
  v_start := acc_fiscal_year_start(make_date(p_fiscal_year, split_part(v_mmdd, '-', 1)::integer, split_part(v_mmdd, '-', 2)::integer));
  return jsonb_build_object('fiscal_year', p_fiscal_year, 'year_start', v_start, 'year_end', ((v_start + interval '1 year')::date - 1));
end $$;

-- What the closing entry of a fiscal year would be: every revenue and expense account's balance at the year end
-- reversed, the difference to the chosen equity account. Writes nothing. can_post says whether approval may post it.
create or replace function acc_fy_close_preview(p_fiscal_year integer, p_equity_code text) returns jsonb language plpgsql stable as $$
declare
  b jsonb; v_start date; v_end date; v_cut date; v_eq record; v_lines jsonb; v_net numeric; v_tb jsonb; v_blockers jsonb := '[]'::jsonb;
  v_unclassified jsonb; v_hash text; v_existing record;
begin
  b := acc_fy_year_bounds(p_fiscal_year);
  v_start := (b->>'year_start')::date; v_end := (b->>'year_end')::date;
  select cutover_date into v_cut from acc_settings order by updated_at limit 1;
  select a.account_code, a.account_id, a.name, a.section, a.is_postable, a.account_type into v_eq
    from acc_fr_accounts() a where a.account_code = btrim(coalesce(p_equity_code, '')) and a.in_chart;
  if not found then raise exception 'ACC:EQUITY_ACCOUNT_REQUIRED'; end if;
  if v_eq.section <> 'equity' or not v_eq.is_postable then raise exception 'ACC:INVALID_EQUITY_ACCOUNT'; end if;

  v_tb := acc_fr_trial_balance(v_start, v_end, '{}'::jsonb);
  with r as (select x from jsonb_array_elements(v_tb->'rows') x),
  pl as (select x->>'account_code' as code, (x->>'own_opening')::numeric + (x->>'own_debit')::numeric - (x->>'own_credit')::numeric as bal,
                x->>'name' as name, nullif(x->>'account_id', '')::uuid as account_id
           from r where x->>'section' in ('sales', 'sales_returns', 'sales_discounts', 'cost_of_sales', 'purchase_returns', 'purchase_discounts',
                                         'inventory_adjustments', 'ga_expenses', 'selling_expenses', 'other_expenses', 'other_income')
             and round((x->>'own_opening')::numeric + (x->>'own_debit')::numeric - (x->>'own_credit')::numeric, 4) <> 0)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', code, 'account_id', account_id, 'name', name,
                    'debit', greatest(-round(bal, 4), 0), 'credit', greatest(round(bal, 4), 0)) order by code collate "C"), '[]'::jsonb),
         coalesce(sum(round(bal, 4)), 0)
    into v_lines, v_net
    from pl;
  select coalesce(jsonb_agg(x->>'account_code' order by x->>'account_code'), '[]'::jsonb) into v_unclassified
    from jsonb_array_elements(v_tb->'rows') x
   where x->>'section' = 'unclassified' and round((x->>'own_opening')::numeric + (x->>'own_debit')::numeric - (x->>'own_credit')::numeric, 4) <> 0;

  if v_net <> 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_code', v_eq.account_code, 'account_id', v_eq.account_id, 'name', v_eq.name,
                 'debit', greatest(v_net, 0), 'credit', greatest(-v_net, 0), 'equity', true));
  end if;
  v_hash := md5(p_fiscal_year::text || '|' || v_eq.account_code || '|' || v_lines::text);

  if v_cut is null or v_end < v_cut then
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'YEAR_KEPT_IN_SMARTLIFE',
      'detail', 'This year is in the imported SmartLife ledger, which closes a year through the next year''s opening entry. Only years of the books kept here are closed here.'));
  end if;
  -- A year that crosses the cutover date is closed here: its window holds the imported part before the cutover and the
  -- native part after it, and the closing entry is dated in the native books.
  if jsonb_array_length(v_unclassified) > 0 then
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'UNCLASSIFIED_ACCOUNTS', 'accounts', v_unclassified,
      'detail', 'Accounts with a balance have no statement section: classify them before closing.'));
  end if;
  if jsonb_array_length(v_lines) = 0 then
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'NOTHING_TO_CLOSE', 'detail', 'No revenue or expense account has a balance.'));
  end if;
  select * into v_existing from acc_fy_closings where fiscal_year = p_fiscal_year and status = 'posted';
  if found then
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'ALREADY_CLOSED', 'closing_id', v_existing.id));
  end if;
  if exists (select 1 from acc_periods where is_closed and v_end between start_date and end_date) then
    v_blockers := v_blockers || jsonb_build_array(jsonb_build_object('code', 'PERIOD_CLOSED', 'detail', 'The period of the last day of the year is closed.'));
  end if;

  return jsonb_build_object('fiscal_year', p_fiscal_year, 'year_start', v_start, 'year_end', v_end, 'cutover_date', v_cut,
    'equity_account', jsonb_build_object('account_code', v_eq.account_code, 'account_id', v_eq.account_id, 'name', v_eq.name),
    'lines', v_lines, 'net_result', -v_net, 'total_debit', (select coalesce(sum((x->>'debit')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'total_credit', (select coalesce(sum((x->>'credit')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'preview_hash', v_hash, 'blockers', v_blockers, 'can_post', jsonb_array_length(v_blockers) = 0);
end $$;

-- Approval: the accountant confirms the preview they saw (its hash). Posts one balanced entry dated the last day of the
-- year, records the closing and audits it. Nothing is posted unless every check passes.
create or replace function acc_fy_close_approve(p_fiscal_year integer, p_equity_code text, p_expected_hash text, p_note text, p_actor uuid)
returns jsonb language plpgsql as $$
declare v_p jsonb; v_id uuid := gen_random_uuid(); v_entry uuid;
begin
  if p_actor is null then raise exception 'ACC:ACTOR_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_fy_close'), p_fiscal_year);
  v_p := acc_fy_close_preview(p_fiscal_year, p_equity_code);
  if v_p->>'preview_hash' is distinct from p_expected_hash then raise exception 'ACC:PREVIEW_CHANGED'; end if;
  if not (v_p->>'can_post')::boolean then
    raise exception 'ACC:CLOSING_BLOCKED' using detail = (select string_agg(x->>'code', ', ') from jsonb_array_elements(v_p->'blockers') x);
  end if;
  v_entry := acc_post_journal_by_account((v_p->>'year_end')::date, 'Year-end closing of fiscal year ' || p_fiscal_year,
    'FY-CLOSE-' || p_fiscal_year, 'year_end_close', v_id,
    (select jsonb_agg(jsonb_build_object('account_id', x->>'account_id', 'debit', (x->>'debit')::numeric, 'credit', (x->>'credit')::numeric,
                                         'description', 'Closing ' || coalesce(x->>'name', x->>'account_code'))) from jsonb_array_elements(v_p->'lines') x),
    p_actor);
  insert into acc_fy_closings (id, fiscal_year, year_start, year_end, equity_account_id, status, preview_hash, net_result, lines, entry_id,
                               approved_by, approval_note)
  values (v_id, p_fiscal_year, (v_p->>'year_start')::date, (v_p->>'year_end')::date, (v_p->'equity_account'->>'account_id')::uuid, 'posted',
          v_p->>'preview_hash', (v_p->>'net_result')::numeric, v_p->'lines', v_entry, p_actor, nullif(btrim(coalesce(p_note, '')), ''));
  insert into acc_fy_closing_audit (closing_id, fiscal_year, action, actor, detail)
  values (v_id, p_fiscal_year, 'approve', p_actor, jsonb_build_object('entry_id', v_entry, 'net_result', v_p->'net_result',
          'equity_account', v_p->'equity_account', 'preview_hash', v_p->>'preview_hash', 'note', p_note));
  return jsonb_build_object('closing_id', v_id, 'entry_id', v_entry, 'fiscal_year', p_fiscal_year, 'net_result', v_p->'net_result');
end $$;

-- Reopen: posts the exact reverse of the closing entry on the same date, with a reason, and audits it.
create or replace function acc_fy_reopen(p_fiscal_year integer, p_reason text, p_actor uuid) returns jsonb language plpgsql as $$
declare v_c acc_fy_closings%rowtype; v_rev uuid;
begin
  if p_actor is null then raise exception 'ACC:ACTOR_REQUIRED'; end if;
  if nullif(btrim(coalesce(p_reason, '')), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  perform pg_advisory_xact_lock(hashtext('acc_fy_close'), p_fiscal_year);
  select * into v_c from acc_fy_closings where fiscal_year = p_fiscal_year and status = 'posted' for update;
  if not found then raise exception 'ACC:NOT_CLOSED'; end if;
  v_rev := acc_post_journal_by_account(v_c.year_end, 'Reopening of fiscal year ' || p_fiscal_year || ': ' || btrim(p_reason),
    'FY-REOPEN-' || p_fiscal_year, 'year_end_close_reversal', v_c.id,
    (select jsonb_agg(jsonb_build_object('account_id', l.account_id, 'debit', l.credit, 'credit', l.debit, 'description', 'Reversal of closing'))
       from acc_journal_lines l where l.entry_id = v_c.entry_id),
    p_actor, v_c.entry_id);
  update acc_fy_closings set status = 'reopened', reopen_entry_id = v_rev, reopened_by = p_actor, reopened_at = now(), reopen_reason = btrim(p_reason)
   where id = v_c.id;
  insert into acc_fy_closing_audit (closing_id, fiscal_year, action, actor, detail)
  values (v_c.id, p_fiscal_year, 'reopen', p_actor, jsonb_build_object('reversal_entry_id', v_rev, 'closing_entry_id', v_c.entry_id, 'reason', btrim(p_reason)));
  return jsonb_build_object('closing_id', v_c.id, 'reversal_entry_id', v_rev, 'fiscal_year', p_fiscal_year);
end $$;

create or replace function acc_fy_closings_list() returns jsonb language sql stable as $$
  select jsonb_build_object(
    'closings', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'fiscal_year', c.fiscal_year, 'year_start', c.year_start, 'year_end', c.year_end,
        'status', c.status, 'net_result', c.net_result, 'equity_account_code', a.account_code, 'equity_account_name', a.name,
        'entry_id', c.entry_id, 'entry_no', e.journal_number, 'reopen_entry_id', c.reopen_entry_id, 'approved_by', u.email, 'approved_at', c.approved_at,
        'approval_note', c.approval_note, 'reopened_by', r.email, 'reopened_at', c.reopened_at, 'reopen_reason', c.reopen_reason)
        order by c.fiscal_year desc, c.approved_at desc)
      from acc_fy_closings c join acc_chart_of_accounts a on a.id = c.equity_account_id join acc_journal_entries e on e.id = c.entry_id
      left join platform_users u on u.id = c.approved_by left join platform_users r on r.id = c.reopened_by), '[]'::jsonb),
    'audit', coalesce((select jsonb_agg(jsonb_build_object('fiscal_year', x.fiscal_year, 'action', x.action, 'actor', u.email, 'at', x.created_at, 'detail', x.detail)
        order by x.created_at desc)
      from acc_fy_closing_audit x left join platform_users u on u.id = x.actor), '[]'::jsonb));
$$;

-- ------------------------------------------------------------------ the old ERP's stock movement log (import later)
-- One row per stock movement of one product in one warehouse, from the capture files
-- Documents/AlFarooque-SmartLife-Archive/stock-movements/*.jsonl ({operation, date_from, date_to, offset, fetched_at, rows}).
-- How each captured operation maps (the import is a later step; nothing is imported by this migration):
--   stock_import           {date, reference_no, product, code, unit, quantity, note, warehouse}       one row, qty_in
--   stock_exchange         {date, reference_no, product, code, unit, quantity, note, warehouse}       one row, qty_out (issue)
--   stock_transfer_report  {id, transfer_no, date, status, product, unit, quantity, cost, total_cost,
--                           transfer_total, from_warehouse, to_warehouse, note}                         two rows: qty_out from the
--                          source warehouse (row_key ...:out) and qty_in to the destination (...:in), unit_cost = cost
--   refunding              {date, operation_type (return_purchases | return_sales), product, code, unit,
--                           incoming, discharge, warehouse}                                             one row, document_backed:
--                          the same returns are in the imported purchase / sales documents
--   transfer               transfer headers only (no product): not imported as movements
-- Rows carry a product code except transfer lines (name only): the import resolves product_id (by code, then by the
-- exact name) and the warehouse name to the ledger branch id; what it cannot resolve stays null and is reported.
-- row_key = operation || ':' || md5 of the row's canonical JSON (plus ':out' / ':in'), so a page captured twice is stored once.
create table if not exists acc_source_stock_movements (
  id                 uuid primary key default gen_random_uuid(),
  source_system      text not null default 'smartlife',
  row_key            text not null,
  operation          text not null check (operation in ('stock_import', 'stock_exchange', 'stock_transfer_report', 'refunding', 'opening_balance')),
  operation_type     text,
  document_backed    boolean not null default false,
  movement_date      date not null,
  movement_at        timestamptz,
  product_id         uuid references inv_products(id),
  source_product_id  text,
  product_code       text,
  product_name       text,
  unit               text,
  branch_id          text,
  branch_name        text,
  counterpart_branch text,
  document_reference text,
  document_id        text,
  status             text,
  note               text,
  qty_in             numeric not null default 0 check (qty_in >= 0),
  qty_out            numeric not null default 0 check (qty_out >= 0),
  unit_cost          numeric,
  total_cost         numeric,
  created_by_name    text,
  capture_file       text not null,
  fetched_at         timestamptz,
  raw_row            jsonb not null,
  imported_at        timestamptz not null default now(),
  imported_by        uuid,
  unique (source_system, row_key),
  check (qty_in = 0 or qty_out = 0)
);
create index if not exists acc_source_stock_movements_product on acc_source_stock_movements (product_id, movement_date);
create index if not exists acc_source_stock_movements_code on acc_source_stock_movements (product_code);
alter table acc_source_stock_movements enable row level security;
comment on table acc_source_stock_movements is
  'v33: the old ERP''s stock movement log (issues, receipts, transfers, returns) from the capture files; see the mapping above the table in acc-schema-v33-financial-reports.sql. Read-only history.';

-- Every stock movement of one product (or all products): one shape whatever the source.
--   direction: qty_in / qty_out are never both non-zero. cost: the cost an incoming row brings (null keeps the average).
create or replace function acc_fr_stock_movements(p_product uuid default null)
returns table (src text, move_key text, product_id uuid, move_date date, move_at timestamptz, move_type text, qty_in numeric, qty_out numeric,
               price numeric, cost numeric, branch_id text, branch_name text, doc_kind text, doc_id text, doc_ref text, created_by text)
language plpgsql stable as $$
declare v_cut date;
begin
  select cutover_date into v_cut from acc_settings order by updated_at limit 1;
  return query
  select 'native'::text, m.id::text, m.product_id, (m.created_at at time zone 'Asia/Riyadh')::date, m.created_at, m.movement_type,
         case when m.movement_type in ('receipt', 'transfer_in', 'adjustment_in', 'return_in') then m.qty else 0::numeric end,
         case when m.movement_type in ('receipt', 'transfer_in', 'adjustment_in', 'return_in') then 0::numeric else m.qty end,
         m.unit_cost, case when m.movement_type in ('receipt', 'adjustment_in') then m.unit_cost end,
         m.warehouse_id::text, w.name, coalesce(m.reference_type, 'stock_movement'), m.reference_id::text, m.reference, u.email
    from inv_stock_movements m
    left join inv_warehouses w on w.id = m.warehouse_id
    left join platform_users u on u.id = m.created_by
   where m.product_id is not null and (p_product is null or m.product_id = p_product)
     and (v_cut is null or (m.created_at at time zone 'Asia/Riyadh')::date >= v_cut)
  union all
  select 'smartlife_log'::text, s.row_key, p.id, s.movement_date, s.movement_at,
         case s.operation when 'stock_import' then 'stock_receipt' when 'stock_exchange' then 'stock_issue'
                          when 'stock_transfer_report' then case when s.qty_in > 0 then 'transfer_in' else 'transfer_out' end
                          else coalesce(s.operation_type, s.operation) end,
         s.qty_in, s.qty_out, s.unit_cost, case when s.qty_in > 0 then s.unit_cost end,
         s.branch_id, s.branch_name, s.operation, s.document_id, s.document_reference, s.created_by_name
    from acc_source_stock_movements s
    join inv_products p on p.id = coalesce(s.product_id,
           (select x.id from inv_products x where x.source_system = s.source_system and x.source_record_id = s.source_product_id limit 1),
           (select x.id from inv_products x where x.sku = s.product_code order by x.id limit 1))
   where not s.document_backed and (p_product is null or p.id = p_product) and (v_cut is null or s.movement_date < v_cut)
  union all
  select 'smartlife_document'::text, r.record_type || ':' || r.external_id || ':' || i.ord, p.id, r.record_date,
         case when coalesce(r.raw_payload->>'date', '') ~ '^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}' then ((r.raw_payload->>'date')::timestamp at time zone 'Asia/Riyadh') end,
         case when r.record_type = 'purchase_invoice' then case when q.qty >= 0 then 'purchase' else 'purchase_return' end
              else case when q.qty >= 0 then 'sale' else 'sale_return' end end,
         case when (r.record_type = 'purchase_invoice') = (q.qty >= 0) then abs(q.qty) else 0::numeric end,
         case when (r.record_type = 'purchase_invoice') = (q.qty >= 0) then 0::numeric else abs(q.qty) end,
         q.price,
         case when r.record_type = 'purchase_invoice' and q.qty > 0 then q.price end,
         nullif(r.raw_payload->>'warehouse_id', ''), null::text, r.record_type, r.external_id,
         coalesce(r.source_reference, r.raw_payload->>'reference_no'), null::text
    from erp_financial_source_records r
    cross join lateral jsonb_array_elements(case when jsonb_typeof(r.raw_payload->'items') = 'array' then r.raw_payload->'items' else '[]'::jsonb end)
         with ordinality as i(item, ord)
    cross join lateral (select case when coalesce(i.item->>'quantity', '') ~ '^-?\d+(\.\d+)?$' then (i.item->>'quantity')::numeric else 0 end as qty,
                               case when r.record_type = 'purchase_invoice'
                                    then coalesce(nullif(i.item->>'net_unit_cost', ''), nullif(i.item->>'unit_cost', ''))
                                    else coalesce(nullif(i.item->>'net_unit_price', ''), nullif(i.item->>'unit_price', '')) end::numeric as price) q
    join inv_products p on p.source_system = coalesce(r.source_system, 'smartlife') and p.source_record_id = i.item->>'product_id'
   where r.record_type in ('purchase_invoice', 'sales_invoice') and q.qty <> 0
     and (p_product is null or p.id = p_product) and (v_cut is null or r.record_date < v_cut);
end $$;

-- Products balances. p_filters: {branch, category, brand, unit, category_type, search, non_zero (true|false)}
create or replace function acc_fr_product_balances(p_from date, p_to date, p_filters jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable as $$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_branch text := nullif(btrim(coalesce(f->>'branch', '')), '');
  v_nonzero boolean := lower(coalesce(f->>'non_zero', '')) in ('true', '1', 'yes');
  v_search text := nullif(btrim(coalesce(f->>'search', '')), '');
  r record; cur uuid; q numeric; avgc numeric; lastc numeric; op numeric; qin numeric; qout numeric; n integer;
  a_id uuid[] := '{}'; a_op numeric[] := '{}'; a_in numeric[] := '{}'; a_out numeric[] := '{}'; a_q numeric[] := '{}';
  a_avg numeric[] := '{}'; a_last numeric[] := '{}'; a_n integer[] := '{}';
  v_rows jsonb := '[]'::jsonb; v_totals jsonb; v_sources jsonb;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  if length(coalesce(v_search, '')) > 100 then raise exception 'ACC:INVALID_FILTER'; end if;
  -- moving average per product, in date order, over every movement up to the last day
  cur := null;
  for r in select m.* from acc_fr_stock_movements(null) m
            where m.move_date <= p_to and (v_branch is null or m.branch_id = v_branch)
            order by m.product_id, m.move_date, m.move_at nulls first, m.src, m.move_key loop
    if cur is distinct from r.product_id then
      if cur is not null then
        a_id := a_id || cur; a_op := a_op || op; a_in := a_in || qin; a_out := a_out || qout; a_q := a_q || q;
        a_avg := a_avg || avgc; a_last := a_last || lastc; a_n := a_n || n;
      end if;
      cur := r.product_id; q := 0; avgc := null; lastc := null; op := 0; qin := 0; qout := 0; n := 0;
    end if;
    if r.qty_in > 0 and r.cost is not null then
      avgc := case when q <= 0 or avgc is null then r.cost else (q * avgc + r.qty_in * r.cost) / (q + r.qty_in) end;
      lastc := r.cost;
    end if;
    q := q + r.qty_in - r.qty_out;
    if r.move_date < p_from then op := op + r.qty_in - r.qty_out;
    else qin := qin + r.qty_in; qout := qout + r.qty_out; n := n + 1; end if;
  end loop;
  if cur is not null then
    a_id := a_id || cur; a_op := a_op || op; a_in := a_in || qin; a_out := a_out || qout; a_q := a_q || q;
    a_avg := a_avg || avgc; a_last := a_last || lastc; a_n := a_n || n;
  end if;

  with p as (
    select p.id, p.sku, p.name, p.name_ar, p.cost_price, p.selling_price, c.name as category, c.type as category_type, b.name as brand, u.name as unit,
           p.category_id, p.brand_id, p.unit_id, k.id as k_id, k.op, k.qin, k.qout, k.q, k.avgc, k.lastc, k.n
      from inv_products p
      left join unnest(a_id, a_op, a_in, a_out, a_q, a_avg, a_last, a_n) as k(id, op, qin, qout, q, avgc, lastc, n) on k.id = p.id
      left join inv_categories c on c.id = p.category_id
      left join inv_brands b on b.id = p.brand_id
      left join inv_units u on u.id = p.unit_id
     where (nullif(f->>'category', '') is null or p.category_id::text = f->>'category')
       and (nullif(f->>'brand', '') is null or p.brand_id::text = f->>'brand')
       and (nullif(f->>'unit', '') is null or p.unit_id::text = f->>'unit')
       and (nullif(f->>'category_type', '') is null or c.type = f->>'category_type')
       and (v_search is null or p.sku ilike '%' || v_search || '%' or p.name ilike '%' || v_search || '%' or coalesce(p.name_ar, '') ilike '%' || v_search || '%')),
  x as (
    select p.*, coalesce(p.op, 0) as opening, coalesce(p.qin, 0) as qty_in, coalesce(p.qout, 0) as qty_out,
           coalesce(p.q, 0) as current_qty, p.avgc as average_cost, p.lastc as last_cost,
           coalesce(p.n, 0) as movements, p.k_id is not null as has_movements
      from p),
  y as (select * from x where not v_nonzero or current_qty <> 0 or opening <> 0 or qty_in <> 0 or qty_out <> 0)
  select coalesce(jsonb_agg(jsonb_build_object(
           'product_id', id, 'code', sku, 'name', name, 'name_ar', name_ar, 'category', category, 'category_type', category_type, 'brand', brand, 'unit', unit,
           'opening_qty', round(opening, 4), 'qty_in', round(qty_in, 4), 'qty_out', round(qty_out, 4), 'current_qty', round(current_qty, 4),
           'unit_cost', round(nullif(cost_price, 0), 4), 'average_cost', round(average_cost, 4), 'last_cost', round(last_cost, 4),
           'stock_value', round(current_qty * average_cost, 4),
           'selling_price', round(nullif(selling_price, 0), 4), 'selling_value', round(current_qty * nullif(selling_price, 0), 4),
           'movements', movements, 'has_movements', has_movements) order by sku collate "C", name), '[]'::jsonb),
         jsonb_build_object('products', count(*), 'opening_qty', round(coalesce(sum(opening), 0), 4), 'qty_in', round(coalesce(sum(qty_in), 0), 4),
           'qty_out', round(coalesce(sum(qty_out), 0), 4), 'current_qty', round(coalesce(sum(current_qty), 0), 4),
           'stock_value', round(coalesce(sum(current_qty * average_cost), 0), 4),
           'stock_value_missing', count(*) filter (where current_qty <> 0 and average_cost is null),
           'selling_value', round(coalesce(sum(current_qty * nullif(selling_price, 0)), 0), 4),
           'selling_value_missing', count(*) filter (where current_qty <> 0 and nullif(selling_price, 0) is null),
           'negative_products', count(*) filter (where current_qty < 0))
    into v_rows, v_totals
    from y;

  select jsonb_build_object(
    'captured_log_rows', (select count(*) from acc_source_stock_movements where not document_backed),
    'captured_log_unresolved', (select count(*) from acc_source_stock_movements s where not s.document_backed and s.product_id is null
                                  and not exists (select 1 from inv_products x where x.sku = s.product_code)),
    'native_rows', (select count(*) from inv_stock_movements where product_id is not null),
    'log_missing', not exists (select 1 from acc_source_stock_movements where not document_backed),
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1))
    into v_sources;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to,
    'filters', jsonb_build_object('branch', v_branch, 'category', f->>'category', 'brand', f->>'brand', 'unit', f->>'unit',
                                  'category_type', f->>'category_type', 'search', v_search, 'non_zero', v_nonzero),
    'rows', v_rows, 'totals', v_totals, 'sources', v_sources);
end $$;

-- One product's movements with the running balance and the moving average cost after each row.
create or replace function acc_fr_stock_card(p_product uuid, p_from date, p_to date, p_branch text default null) returns jsonb
language plpgsql stable as $$
declare r record; q numeric := 0; avgc numeric; op numeric := 0; opavg numeric; v_lines jsonb := '[]'::jsonb; v_prod jsonb; v_branch text := nullif(btrim(coalesce(p_branch, '')), '');
begin
  if p_product is null then raise exception 'ACC:PRODUCT_REQUIRED'; end if;
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select jsonb_build_object('product_id', p.id, 'code', p.sku, 'name', p.name, 'name_ar', p.name_ar, 'unit', u.name, 'category', c.name,
                            'unit_cost', nullif(p.cost_price, 0), 'selling_price', nullif(p.selling_price, 0), 'source_record_id', p.source_record_id)
    into v_prod from inv_products p left join inv_units u on u.id = p.unit_id left join inv_categories c on c.id = p.category_id where p.id = p_product;
  if v_prod is null then raise exception 'ACC:PRODUCT_NOT_FOUND'; end if;
  for r in select m.* from acc_fr_stock_movements(p_product) m
            where m.move_date <= p_to and (v_branch is null or m.branch_id = v_branch)
            order by m.move_date, m.move_at nulls first, m.src, m.move_key loop
    if r.qty_in > 0 and r.cost is not null then
      avgc := case when q <= 0 or avgc is null then r.cost else (q * avgc + r.qty_in * r.cost) / (q + r.qty_in) end;
    end if;
    q := q + r.qty_in - r.qty_out;
    if r.move_date < p_from then op := q; opavg := avgc; continue; end if;
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('src', r.src, 'key', r.move_key, 'date', r.move_date, 'at', r.move_at, 'type', r.move_type,
      'doc_kind', r.doc_kind, 'doc_id', r.doc_id, 'doc_ref', r.doc_ref, 'price', round(r.price, 4), 'qty_in', round(r.qty_in, 4), 'qty_out', round(r.qty_out, 4),
      'balance', round(q, 4), 'average_cost', round(avgc, 4), 'branch_id', r.branch_id, 'branch_name', r.branch_name, 'created_by', r.created_by));
  end loop;
  return jsonb_build_object('product', v_prod, 'date_from', p_from, 'date_to', p_to, 'branch', v_branch,
    'opening_qty', round(op, 4), 'opening_average_cost', round(opavg, 4), 'closing_qty', round(q, 4), 'closing_average_cost', round(avgc, 4),
    'lines', v_lines,
    'log_missing', not exists (select 1 from acc_source_stock_movements where not document_backed));
end $$;

-- ------------------------------------------------------------------ access
-- Only the server (service role) may read the tables and the view or call these functions.
do $$
declare r text; f text; t text;
begin
  foreach t in array array['acc_fr_ledger_lines', 'acc_fr_account_classes', 'acc_fy_closings', 'acc_fy_closing_audit', 'acc_source_stock_movements'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant all on public.%I to service_role', t); end if;
  end loop;
  foreach f in array array[
    'acc_fr_scope_lines(date,date)', 'acc_fr_accounts()', 'acc_fr_trial_balance(date,date,jsonb)', 'acc_fr_opening_check(date)',
    'acc_fr_dimensions()', 'acc_fy_year_bounds(integer)', 'acc_fy_close_preview(integer,text)', 'acc_fy_close_approve(integer,text,text,text,uuid)',
    'acc_fy_reopen(integer,text,uuid)', 'acc_fy_closings_list()', 'acc_fr_stock_movements(uuid)', 'acc_fr_product_balances(date,date,jsonb)',
    'acc_fr_stock_card(uuid,date,date,text)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

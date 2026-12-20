-- Accounting v33: one ledger-report engine for the financial reports (trial balance, financial position, income
-- statement), the fiscal-year closing preview (approval comes in a later release), and products balances with the
-- stock card.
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
--   acc_fr_posting_evidence        per entry: what a read of SmartLife's own journal list said (posted / draft).
--   acc_fr_classification_exceptions  an account an accountant approved to sit in a statement section that differs
--                                  from its account type.
--   acc_fy_year_bounds / acc_fy_close_preview   year-end closing PREVIEW only: the entry that would close revenue and
--                                  expenses into equity, with every reason it could not be approved. Nothing is written;
--                                  approval and reopen come in a later release.
--   acc_fr_warehouse_links         a native warehouse that is the same place as an old ERP branch (one stock key).
--   acc_source_stock_coverage      which operation / period of the captured stock log has been imported completely.
--   acc_source_stock_movements     the old ERP's stock movement log, imported later from the capture files.
--   acc_fr_stock_movements         every stock movement of a product: native, captured, or (until the capture is
--                                  imported) the item lines of the imported purchase and sales documents.
--   acc_fr_product_balances        opening, in, out, current, unit / average cost, stock and selling value per product.
--   acc_fr_stock_card              one product's movements with running balance and moving average cost.
--
-- Rules
--   Imported posting state (column posting_class of acc_fr_ledger_lines): 'posted' (stored as posted, or NULL with
--     evidence that it is posted), 'unconfirmed' (NULL, no evidence: counted and disclosed, left out on request), and
--     never counted: drafts (stored 'unposted' or evidence 'unposted') and unknown statuses (counted in a check).
--   Reports show figures and checks with their numbers (ledger balance, each journal's balance, headers without lines,
--     lines without an account, entries left out, unconfirmed entries, type / heading conflicts, the opening carried
--     from the year before). A check never declares the books correct and never hides a figure.
--   A line without an account number is kept under its own key '' (never a chart account), in the totals and the proof,
--     which compares every line with the amounts the account rows carry.
--   An account whose type does not fit its heading's section (an asset under an expense or a liability heading) is
--     shown by its TYPE and listed as a conflict until an accountant records an exception.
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
--     acc_fr_branch_key(text), acc_fr_posting_class(text, text), acc_fr_stock_log_gaps(date),
--     acc_fr_stock_movements(uuid), acc_fy_close_preview(integer, text), acc_fy_year_bounds(integer),
--     acc_fr_dimensions(), acc_fr_opening_check(date), acc_fr_trial_balance(date, date, jsonb), acc_fr_accounts(),
--     acc_fr_scope_lines(date, date, boolean), acc_fr_scope_headers(date, date), acc_fr_section_fits(text, text),
--     acc_fr_valuation(uuid, date, text), acc_fr_log_product_id(uuid, text, text, text);
--   drop view if exists acc_fr_ledger_lines;
--   drop table if exists acc_source_stock_coverage, acc_source_stock_movements, acc_fr_warehouse_links, acc_fr_account_classes,
--     acc_fr_classification_exceptions, acc_fr_posting_evidence;

begin;

-- ------------------------------------------------------------------ statement sections and parties per heading
create table if not exists acc_fr_account_classes (
  heading_code text primary key,
  section      text check (section in ('assets', 'liabilities', 'equity', 'sales', 'sales_returns', 'sales_discounts',
                                       'cost_of_sales', 'purchase_returns', 'purchase_discounts', 'inventory_adjustments',
                                       'ga_expenses', 'selling_expenses', 'other_expenses', 'other_income')),
  party        text check (party in ('customer', 'supplier')),
  party_mixed  boolean not null default false,   -- named by both sales and purchase documents: party decided per account
  note         text,
  updated_at   timestamptz not null default now(),
  updated_by   uuid,
  check (section is not null or party is not null or party_mixed),
  check (not (party_mixed and party is not null))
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
-- One row per heading (a heading named by both sales and purchase documents is mixed and is left for an account-level
-- decision).
insert into acc_fr_account_classes (heading_code, party, party_mixed, note)
select x.account_code, case when count(distinct x.party) = 1 then min(x.party) end, count(distinct x.party) > 1,
       case when count(distinct x.party) = 1 then 'Parent heading of the party accounts named by imported ' || min(x.record_type) || ' records'
            else 'Mixed: named by both sales and purchase documents; the party is decided per account' end
  from (select distinct p.account_code, r.record_type, case when r.record_type = 'sales_invoice' then 'customer' else 'supplier' end as party
          from erp_financial_source_records r
          join acc_chart_of_accounts c on c.account_code = r.raw_payload->>'account_num'
          join acc_chart_of_accounts p on p.id = c.parent_id
         where r.record_type in ('sales_invoice', 'purchase_invoice') and not coalesce(p.is_postable, false)) x
 group by x.account_code
on conflict (heading_code) do update
  set party = case when excluded.party_mixed or acc_fr_account_classes.party_mixed then null else coalesce(acc_fr_account_classes.party, excluded.party) end,
      party_mixed = acc_fr_account_classes.party_mixed or excluded.party_mixed;
-- The customers heading by its name, unless the documents showed it mixed.
insert into acc_fr_account_classes (heading_code, party, note)
select c.account_code, 'customer', 'SmartLife heading: customers'
  from acc_chart_of_accounts c where c.account_code = '10201' and c.name like '%العملاء%'
on conflict (heading_code) do update set party = coalesce(acc_fr_account_classes.party, excluded.party)
 where not acc_fr_account_classes.party_mixed;

-- An account approved to sit in a section its type would not put it in (a legacy classification). Without a row here
-- the account's type decides and the conflict is reported.
create table if not exists acc_fr_classification_exceptions (
  account_code text primary key,
  section      text not null check (section in ('assets', 'liabilities', 'equity', 'sales', 'sales_returns', 'sales_discounts',
                                                'cost_of_sales', 'purchase_returns', 'purchase_discounts', 'inventory_adjustments',
                                                'ga_expenses', 'selling_expenses', 'other_expenses', 'other_income')),
  note         text not null,
  approved_by  uuid not null,
  approved_at  timestamptz not null default now()
);
alter table acc_fr_classification_exceptions enable row level security;

-- ------------------------------------------------------------------ which imported entries are posted
-- The entry read of the old ERP does not say whether an entry is a draft (apps/shared/journalEntries.js stores NULL);
-- only its journal list does. Evidence from a read of that list is recorded per entry here (loaded by the final
-- one-time import; nothing is seeded). The reports never claim an entry is posted: they disclose what is not confirmed.
create table if not exists acc_fr_posting_evidence (
  source_system text not null default 'smartlife',
  entry_id      text not null,
  status        text not null check (status in ('posted', 'unposted')),
  checked_at    timestamptz not null,
  evidence      text not null,
  recorded_at   timestamptz not null default now(),
  recorded_by   uuid,
  primary key (source_system, entry_id, checked_at)
);
alter table acc_fr_posting_evidence enable row level security;

-- One imported entry: 'posted' (stored as posted, or NULL and the latest evidence says posted), 'draft' (stored as
-- unposted, or NULL and the latest evidence says unposted), 'unconfirmed' (NULL and no evidence), 'unknown' (another
-- stored status). The reports count 'posted' and 'unconfirmed' (disclosed, and left out on request); never the others.
create or replace function acc_fr_posting_class(p_status text, p_entry_id text) returns text language sql stable as $$
  select case
    when p_status = 'posted' then 'posted'
    when p_status = 'unposted' then 'draft'
    when p_status is not null then 'unknown'
    else coalesce((select case x.status when 'posted' then 'posted' else 'draft' end
                     from acc_fr_posting_evidence x where x.source_system = 'smartlife' and x.entry_id = p_entry_id
                    order by x.checked_at desc limit 1), 'unconfirmed') end;
$$;

-- ------------------------------------------------------------------ both ledgers, posted lines, with branch and cost centre
-- account_code '' = a line without an account number: its own key, never a chart account (chart codes are never blank).
create or replace view public.acc_fr_ledger_lines
with (security_invoker = true) as
select 'native'::text as src, e.id::text as entry_key, e.entry_date, e.journal_number as entry_no,
       coalesce(e.source_type, 'manual') as entry_kind,
       coalesce(e.source_type, '') in ('opening_balance', 'opening_balance_reversal') as is_opening,
       coalesce(e.source_type, '') in ('year_end_close', 'year_end_close_reversal') as is_closing,
       'posted'::text as posting_class,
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
       p.cls,
       e.reference_number, e.description, e.related_id,
       coalesce(btrim(l.account_number), ''), l.account_name, l.statement,
       case when l.side = 'debit' then l.value else 0 end, case when l.side = 'credit' then l.value else 0 end,
       coalesce(nullif(btrim(l.branch_id), ''), nullif(btrim(e.branch_id), '')),
       nullif(nullif(btrim(l.cost_center_number), ''), '0'), l.cost_center_name,
       e.entry_seq::numeric, l.id::text
  from public.erp_smartlife_journal_lines l
  join public.erp_smartlife_journal_entries e on e.tenant_id = l.tenant_id and e.source_system = l.source_system and e.entry_id = l.entry_id
 cross join lateral (select public.acc_fr_posting_class(e.posting_status, e.entry_id) as cls) p
 where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
   and p.cls in ('posted', 'unconfirmed');

comment on view public.acc_fr_ledger_lines is
  'v33: ledger lines of the native books (posted) and of the imported SmartLife ledger copy (posted or unconfirmed: posting_class), with branch and cost centre. Read through acc_fr_scope_lines, which applies the cutover rule.';

-- ------------------------------------------------------------------ the lines of a window (rule of acc_report_window)
-- p_exclude_unconfirmed: leave out the imported entries whose posting state no evidence confirms.
create or replace function acc_fr_scope_lines(p_from date, p_to date, p_exclude_unconfirmed boolean default false)
returns table (bucket text, src text, entry_key text, entry_date date, entry_no text, entry_kind text, is_opening boolean,
               reference text, entry_description text, source_ref text, account_code text, account_name text,
               line_description text, debit numeric, credit numeric, branch_id text, cost_center_number text,
               cost_center_name text, entry_order numeric, line_key text, posting_class text)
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
         l.cost_center_name, l.entry_order, l.line_key, l.posting_class
    from public.acc_fr_ledger_lines l cross join v
   where (not p_exclude_unconfirmed or l.posting_class = 'posted')
     and ((l.src = 'native' and l.entry_date >= v.nfr and l.entry_date < v.nto and not l.is_opening)
      or (l.src = 'imported'
          and ((l.is_opening and l.entry_date >= v.iof and l.entry_date < v.iot)
            or (not l.is_opening and l.entry_date >= v.ifr and l.entry_date < v.ito))));
$$;

-- The imported entry headers a window reads (opening entries of its fiscal year, other entries of its imported range),
-- with their posting class: the source of every check that starts from headers rather than lines.
create or replace function acc_fr_scope_headers(p_from date, p_to date)
returns table (entry_id text, entry_number text, entry_date date, entry_type text, posting_status text, cls text)
language sql stable as $$
  with w as (select acc_report_window(p_from, p_to, 'combined') as j)
  select e.entry_id, e.entry_number, e.entry_date, e.entry_type, e.posting_status, acc_fr_posting_class(e.posting_status, e.entry_id)
    from erp_smartlife_journal_entries e, w
   where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife'
     and ((e.entry_type = 'open_dailymove' and e.entry_date >= (j->>'imp_open_from')::date and e.entry_date < (j->>'imp_open_to')::date)
       or (coalesce(e.entry_type, '') <> 'open_dailymove' and e.entry_date >= (j->>'imp_from')::date and e.entry_date < (j->>'imp_to')::date));
$$;

-- ------------------------------------------------------------------ the chart as a tree
-- section_source: 'exception' (approved), 'heading', 'type' (no mapped heading), 'type_override' (the heading's section
-- is not one an account of this type can have: the type decides and class_conflict is true), 'prefix' (an imported
-- number missing from the chart, placed under the heading its number starts with), 'none'.
-- Sections an account type may sit in: Asset -> assets; Liability -> liabilities; Equity -> equity; Revenue -> sales,
-- sales returns, sales discounts, other income; Expense -> cost of sales, purchase returns, purchase discounts,
-- inventory adjustments, G&A, selling, other expenses. An untyped account takes its heading's section.
create or replace function acc_fr_section_fits(p_type text, p_section text) returns boolean language sql immutable as $$
  select case p_type
    when 'Asset' then p_section = 'assets'
    when 'Liability' then p_section = 'liabilities'
    when 'Equity' then p_section = 'equity'
    when 'Revenue' then p_section in ('sales', 'sales_returns', 'sales_discounts', 'other_income')
    when 'Expense' then p_section in ('cost_of_sales', 'purchase_returns', 'purchase_discounts', 'inventory_adjustments',
                                      'ga_expenses', 'selling_expenses', 'other_expenses')
    else true end;
$$;

create or replace function acc_fr_accounts()
returns table (account_code text, account_id uuid, name text, name_ar text, account_type text, parent_code text, level integer,
               path text[], is_postable boolean, is_active boolean, in_chart boolean, section text, section_source text, party text,
               class_conflict boolean, heading_section text)
language sql stable as $$
  with recursive t as (
    select c.id, c.account_code, 1 as level, array[c.account_code] as path
      from acc_chart_of_accounts c
     where btrim(c.account_code) <> ''
       and (c.parent_id is null or not exists (select 1 from acc_chart_of_accounts p where p.id = c.parent_id))
    union all
    select c.id, c.account_code, t.level + 1, t.path || c.account_code
      from acc_chart_of_accounts c join t on c.parent_id = t.id
     where t.level < 40 and not (c.account_code = any(t.path)) and btrim(c.account_code) <> ''
  ),
  charted as (
    select c.account_code, c.id as account_id, c.name, c.name_ar, c.account_type, p.account_code as parent_code, t.level, t.path,
           coalesce(c.is_postable, true) as is_postable, coalesce(c.is_active, true) as is_active, true as in_chart,
           (select k.section from unnest(t.path) with ordinality u(code, ord) join acc_fr_account_classes k on k.heading_code = u.code
             where k.section is not null order by u.ord desc limit 1) as mapped,
           -- the nearest heading that says anything about the party; a mixed heading says "decide per account" (null)
           (select k.party from unnest(t.path) with ordinality u(code, ord) join acc_fr_account_classes k on k.heading_code = u.code
             where k.party is not null or k.party_mixed order by u.ord desc limit 1) as party,
           x.section as excepted
      from t join acc_chart_of_accounts c on c.id = t.id left join acc_chart_of_accounts p on p.id = c.parent_id
      left join acc_fr_classification_exceptions x on x.account_code = c.account_code
  ),
  -- one row per imported account number missing from the chart; '' = lines without a number (its own key)
  ledger_only as (
    select coalesce(btrim(l.account_number), '') as account_code, max(l.account_name) as name
      from erp_smartlife_journal_lines l
     where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
       and not exists (select 1 from acc_chart_of_accounts c where c.account_code = coalesce(btrim(l.account_number), ''))
     group by 1
  ),
  typed as (
    select c.*,
           case c.account_type when 'Asset' then 'assets' when 'Liability' then 'liabilities' when 'Equity' then 'equity'
                               when 'Revenue' then 'other_income' when 'Expense' then 'other_expenses' end as by_type,
           c.mapped is not null and c.account_type is not null and not acc_fr_section_fits(c.account_type, c.mapped) as misfit
      from charted c
  ),
  resolved as (
    select account_code, account_id, name, name_ar, account_type, parent_code, level, path, is_postable, is_active, in_chart,
           case when excepted is not null then excepted when misfit then by_type else coalesce(mapped, by_type, 'unclassified') end as section,
           case when excepted is not null then 'exception' when misfit then 'type_override'
                when mapped is not null then 'heading' when account_type is not null then 'type' else 'none' end as section_source,
           party,
           excepted is null and misfit as class_conflict,
           mapped as heading_section
      from typed
  )
  select * from resolved
  union all
  -- An imported number missing from the chart sits under the longest chart number it starts with (the old ERP's numbers
  -- are hierarchical) and takes that heading's section and party; with no such heading, or without a number at all, it
  -- stays unclassified at level 1.
  select o.account_code, null, case when o.account_code = '' then 'Lines without an account number' else coalesce(o.name, '') end,
         null, null, h.account_code, coalesce(h.level + 1, 1),
         coalesce(h.path, array[]::text[]) || o.account_code, true, true, false,
         coalesce(h.section, 'unclassified'), case when h.account_code is null then 'none' else 'prefix' end, h.party, false, h.heading_section
    from ledger_only o
    left join lateral (select r.* from resolved r where o.account_code <> '' and o.account_code like r.account_code || '%' and not r.is_postable
                        order by length(r.account_code) desc limit 1) h on true;
$$;

-- ------------------------------------------------------------------ is a year's opening entry the closing of the year before?
-- For the fiscal year starting p_year_start: per account, the old ERP's opening entry of that year against the closing
-- balance of the previous year computed from that year's own lines (its opening entry plus its movement). Expected:
-- asset, liability and unclassified accounts carried unchanged; revenue and expense accounts opened at zero; the
-- previous year's result added to equity. Every account that does not fit that, and the equity difference that the
-- result does not explain, is listed ('unexplained'). Figures are never adjusted.
create or replace function acc_fr_opening_check(p_year_start date) returns jsonb language plpgsql stable as $$
declare v_prev date; v_rows jsonb; v_sum jsonb; v_has_prev boolean; v_has_open boolean;
begin
  if p_year_start is null then raise exception 'ACC:INVALID_DATE'; end if;
  v_prev := (p_year_start - interval '1 year')::date;
  v_has_open := exists (select 1 from acc_fr_ledger_lines x where x.src = 'imported' and x.is_opening and x.entry_date >= p_year_start and x.entry_date < (p_year_start + interval '1 year')::date);
  v_has_prev := exists (select 1 from acc_fr_ledger_lines x where x.src = 'imported' and x.entry_date >= v_prev and x.entry_date < p_year_start);
  with l as (
    select x.account_code, x.is_opening, x.entry_date, x.debit - x.credit as net
      from acc_fr_ledger_lines x where x.src = 'imported' and x.entry_date >= v_prev and x.entry_date < (p_year_start + interval '1 year')::date),
  prev as (select account_code, sum(net) as net from l where entry_date < p_year_start group by 1),
  open as (select account_code, sum(net) as net from l where entry_date >= p_year_start and is_opening group by 1),
  j as (select coalesce(p.account_code, o.account_code) as account_code, coalesce(p.net, 0) as closing_before, coalesce(o.net, 0) as opening
          from prev p full join open o on o.account_code = p.account_code),
  k as (select j.*, coalesce(a.section, 'unclassified') as section,
               case when coalesce(a.section, 'unclassified') in ('assets', 'liabilities', 'equity', 'unclassified') then 'position' else 'income' end as fam
          from j left join acc_fr_accounts() a on a.account_code = j.account_code),
  s as (select coalesce(sum(closing_before) filter (where fam = 'income'), 0) as result_closed,
               coalesce(sum(opening - closing_before) filter (where section = 'equity'), 0) as equity_diff from k)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', account_code, 'section', section, 'closing_before', round(closing_before, 4),
           'opening', round(opening, 4), 'difference', round(opening - closing_before, 4),
           'why', case when fam = 'income' then 'revenue or expense account opened with a balance' else 'balance not carried' end)
           order by account_code collate "C")
           filter (where (fam = 'income' and abs(opening) >= 0.00005)
                      or (fam = 'position' and section <> 'equity' and abs(opening - closing_before) >= 0.00005)), '[]'::jsonb),
         (select jsonb_build_object('result_closed', round(s.result_closed, 4), 'equity_difference', round(s.equity_diff, 4),
                  'equity_unexplained', round(s.equity_diff - s.result_closed, 4)) from s)
    into v_rows, v_sum
    from k;
  return jsonb_build_object('year_start', p_year_start, 'previous_year_start', v_prev, 'applicable', v_has_open and v_has_prev,
    'has_opening_entry', v_has_open, 'has_previous_year', v_has_prev,
    'summary', v_sum, 'unexplained', v_rows,
    'carries_forward', v_has_open and v_has_prev and jsonb_array_length(v_rows) = 0 and abs((v_sum->>'equity_unexplained')::numeric) < 0.00005 * greatest(1, (select count(*) from acc_fr_accounts())));
end $$;

-- ------------------------------------------------------------------ the engine: trial balance
-- p_filters: {branch, cost_center, account_type ('Asset'|'Liability'|'Equity'|'Revenue'|'Expense'|'untyped'), search,
--             party ('customer'|'supplier'), include_zero (true|false), exclude_unconfirmed (true|false)}
-- Returns the figures and a set of checks with their numbers. The checks never declare the books correct: a passing
-- check says only that this particular test found nothing.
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
  v_xun boolean := lower(coalesce(f->>'exclude_unconfirmed', '')) in ('true', '1', 'yes');
  v_w jsonb; v_rows jsonb; v_totals jsonb; v_check jsonb; v_closing jsonb; v_warn jsonb := '[]'::jsonb; v_fs date; v_max integer;
  v_excluded jsonb; v_unconfirmed jsonb; v_conflicts jsonb; v_uneven jsonb; v_empty jsonb; v_opening jsonb;
begin
  if v_type is not null and v_type not in ('Asset', 'Liability', 'Equity', 'Revenue', 'Expense', 'untyped') then raise exception 'ACC:INVALID_FILTER'; end if;
  if v_party is not null and v_party not in ('customer', 'supplier') then raise exception 'ACC:INVALID_FILTER'; end if;
  if length(coalesce(v_search, '')) > 100 then raise exception 'ACC:INVALID_FILTER'; end if;
  v_w := acc_report_window(p_from, p_to, 'combined');

  with s as (select * from acc_fr_scope_lines(p_from, p_to, v_xun)),
  chk as (
    select coalesce(sum(s.debit) filter (where s.bucket = 'opening'), 0) as od, coalesce(sum(s.credit) filter (where s.bucket = 'opening'), 0) as oc,
           coalesce(sum(s.debit) filter (where s.bucket = 'movement'), 0) as md, coalesce(sum(s.credit) filter (where s.bucket = 'movement'), 0) as mc,
           coalesce(sum(s.debit) filter (where s.bucket = 'closing'), 0) as cd, coalesce(sum(s.credit) filter (where s.bucket = 'closing'), 0) as cc,
           count(*) filter (where s.bucket in ('opening', 'movement')) as n
      from s),
  -- every scoped line must reach exactly one account row: the amounts the account rows carry (a missing row drops a
  -- line, a duplicated row counts it twice) must equal the lines, and every account key must be unique
  own_all as (
    select s.account_code, sum(s.debit) as d, sum(s.credit) as c from s where s.bucket in ('opening', 'movement') group by s.account_code),
  keys as (select count(*) as n, count(distinct a.account_code) as distinct_n from acc_fr_accounts() a),
  rep as (
    select coalesce(sum(o.d), 0) as d, coalesce(sum(o.c), 0) as c, (select n = distinct_n from keys) as unique_keys
      from own_all o join acc_fr_accounts() a on a.account_code = o.account_code),
  -- each entry on its own: debit = credit per journal (two uneven journals can cancel each other in the totals)
  per_entry as (
    select s.src, s.entry_key, max(s.entry_no) as entry_no, min(s.entry_date) as entry_date, sum(s.debit) - sum(s.credit) as diff
      from s group by s.src, s.entry_key having abs(sum(s.debit) - sum(s.credit)) >= 0.00005),
  blank as (select count(*) as bn, coalesce(sum(s.debit), 0) as bd, coalesce(sum(s.credit), 0) as bc from s where s.account_code = '')
  select jsonb_build_object(
           'opening_debit', round(od, 4), 'opening_credit', round(oc, 4), 'movement_debit', round(md, 4), 'movement_credit', round(mc, 4),
           'total_debit', round(od + md, 4), 'total_credit', round(oc + mc, 4), 'difference', round(od + md - oc - mc, 8),
           'balanced', abs(od + md - oc - mc) < 0.00005 and abs(od - oc) < 0.00005 and abs(md - mc) < 0.00005, 'lines', n,
           'represented_debit', round(rep.d, 4), 'represented_credit', round(rep.c, 4),
           'account_keys_unique', rep.unique_keys,
           'all_lines_represented', rep.unique_keys and abs(rep.d - od - md) < 0.00005 and abs(rep.c - oc - mc) < 0.00005,
           'lines_without_account', blank.bn, 'lines_without_account_debit', round(blank.bd, 4), 'lines_without_account_credit', round(blank.bc, 4)),
         jsonb_build_object('debit', round(cd, 4), 'credit', round(cc, 4)),
         jsonb_build_object('entries', (select count(*) from per_entry),
           'difference', (select round(coalesce(sum(diff), 0), 4) from per_entry),
           'list', coalesce((select jsonb_agg(jsonb_build_object('src', p.src, 'entry_key', p.entry_key, 'entry_no', p.entry_no, 'entry_date', p.entry_date,
                                                'difference', round(p.diff, 4)) order by abs(p.diff) desc, p.entry_date) from (select * from per_entry order by abs(diff) desc limit 50) p), '[]'::jsonb))
    into v_check, v_closing, v_uneven
    from chk, rep, blank;

  -- entry headers the window reads with no line at all (an import that kept the header and lost its details), and
  -- imported entries left out (drafts, unknown statuses) or counted without confirmation
  with h as (select * from acc_fr_scope_headers(p_from, p_to)),
  hl as (select h.*, exists (select 1 from erp_smartlife_journal_lines l where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.entry_id = h.entry_id) as has_lines from h),
  sums as (
    select h.entry_id, h.cls, coalesce(sum(l.value) filter (where l.side = 'debit'), 0) as d, coalesce(sum(l.value) filter (where l.side = 'credit'), 0) as c
      from h left join erp_smartlife_journal_lines l on l.tenant_id = 'alfarooque' and l.source_system = 'smartlife' and l.entry_id = h.entry_id
     group by h.entry_id, h.cls)
  select jsonb_build_object('entries', (select count(*) from hl where not has_lines and cls in ('posted', 'unconfirmed'))
                              + (select count(*) from acc_journal_entries e where e.status = 'Posted' and e.entry_date >= p_from and e.entry_date <= p_to
                                   and not exists (select 1 from acc_journal_lines l where l.entry_id = e.id)),
           'list', coalesce((select jsonb_agg(jsonb_build_object('src', 'imported', 'entry_no', entry_number, 'entry_date', entry_date) order by entry_date)
                               from hl where not has_lines and cls in ('posted', 'unconfirmed')), '[]'::jsonb)
                   || coalesce((select jsonb_agg(jsonb_build_object('src', 'native', 'entry_no', e.journal_number, 'entry_date', e.entry_date) order by e.entry_date)
                                  from acc_journal_entries e where e.status = 'Posted' and e.entry_date >= p_from and e.entry_date <= p_to
                                   and not exists (select 1 from acc_journal_lines l where l.entry_id = e.id)), '[]'::jsonb)),
         jsonb_build_object('entries', (select count(*) from sums where cls in ('draft', 'unknown')),
           'debit', (select round(coalesce(sum(d), 0), 4) from sums where cls in ('draft', 'unknown')),
           'credit', (select round(coalesce(sum(c), 0), 4) from sums where cls in ('draft', 'unknown')),
           'statuses', coalesce((select jsonb_agg(distinct coalesce(h.posting_status, 'draft (evidence)')) from h where h.cls in ('draft', 'unknown')), '[]'::jsonb),
           'entry_numbers', coalesce((select jsonb_agg(h.entry_number order by h.entry_number) from h where h.cls in ('draft', 'unknown')), '[]'::jsonb)),
         jsonb_build_object('entries', (select count(*) from sums where cls = 'unconfirmed'),
           'debit', (select round(coalesce(sum(d), 0), 4) from sums where cls = 'unconfirmed'),
           'credit', (select round(coalesce(sum(c), 0), 4) from sums where cls = 'unconfirmed'),
           'included', not v_xun)
    into v_empty, v_excluded, v_unconfirmed;

  with own as (
    select s.account_code, max(s.account_name) as line_name,
           coalesce(sum(s.debit - s.credit) filter (where s.bucket = 'opening'), 0) as opening,
           coalesce(sum(s.debit) filter (where s.bucket = 'movement'), 0) as debit,
           coalesce(sum(s.credit) filter (where s.bucket = 'movement'), 0) as credit
      from acc_fr_scope_lines(p_from, p_to, v_xun) s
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
           a.section, a.section_source, a.party, a.class_conflict, a.heading_section,
           exists (select 1 from m where m.account_code = a.account_code) as matched,
           a.opening as own_opening, a.debit as own_debit, a.credit as own_credit,
           u.opening, u.debit, u.credit, u.opening + u.debit - u.credit as closing, u.accounts
      from up u join acc a on a.account_code = u.account_code)
  select coalesce(jsonb_agg(jsonb_build_object(
           'account_code', s.account_code, 'account_id', s.account_id, 'name', s.name, 'name_ar', s.name_ar,
           'account_type', s.account_type, 'parent_code', s.parent_code, 'level', s.level, 'is_postable', s.is_postable,
           'in_chart', s.in_chart, 'section', s.section, 'section_source', s.section_source, 'party', s.party, 'matched', s.matched,
           'class_conflict', s.class_conflict, 'heading_section', s.heading_section, 'unassigned', s.account_code = '',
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
            -- the sum of the four-decimal figures each account row shows, so the footer equals the rows added by hand
            'opening_debit', coalesce(sum(round(greatest(m.opening, 0), 4)), 0), 'opening_credit', coalesce(sum(round(greatest(-m.opening, 0), 4)), 0),
            'debit', coalesce(sum(round(m.debit, 4)), 0), 'credit', coalesce(sum(round(m.credit, 4)), 0),
            'closing_debit', coalesce(sum(round(greatest(m.opening + m.debit - m.credit, 0), 4)), 0),
            'closing_credit', coalesce(sum(round(greatest(-(m.opening + m.debit - m.credit), 0), 4)), 0),
            'net', coalesce(sum(round(m.opening + m.debit - m.credit, 4)), 0)) from m)
    into v_rows, v_totals
    from shaped s;

  -- the fiscal year's opening against the year before (imported years only)
  v_fs := (v_w->>'fiscal_year_start')::date;
  if v_fs is not null then
    v_opening := acc_fr_opening_check(v_fs);
    if not (v_opening->>'has_opening_entry')::boolean and (v_opening->>'has_previous_year')::boolean then
      v_warn := v_warn || jsonb_build_array('OPENING_ENTRY_MISSING');
    end if;
  end if;
  if v_cc is not null and exists (select 1 from acc_fr_scope_lines(p_from, p_to, v_xun) s where s.src = 'native') then
    v_warn := v_warn || jsonb_build_array('NATIVE_LINES_HAVE_NO_COST_CENTER');
  end if;
  if v_branch is not null and exists (select 1 from acc_fr_scope_lines(p_from, p_to, v_xun) s where s.src = 'native') then
    v_warn := v_warn || jsonb_build_array('NATIVE_LINES_HAVE_NO_BRANCH');
  end if;
  select coalesce(max(level), 0) into v_max from acc_fr_accounts();
  -- accounts with figures whose type does not fit their heading's section (shown by type until an exception is approved)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', x->>'account_code', 'account_type', x->>'account_type',
           'heading_section', x->>'heading_section', 'shown_as', x->>'section') order by x->>'account_code'), '[]'::jsonb)
    into v_conflicts
    from jsonb_array_elements(v_rows) x where (x->>'class_conflict')::boolean and (x->>'matched')::boolean;

  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'scope', v_w, 'cutover_date', v_w->'cutover_date',
    'fiscal_year_start', v_w->'fiscal_year_start',
    'filters', jsonb_build_object('branch', v_branch, 'cost_center', v_cc, 'account_type', v_type, 'search', v_search, 'party', v_party,
                                  'include_zero', v_zero, 'exclude_unconfirmed', v_xun),
    'rows', v_rows, 'totals', v_totals, 'ledger_check', v_check, 'closing_entries', v_closing,
    'uneven_entries', v_uneven, 'entries_without_lines', v_empty, 'excluded_entries', v_excluded, 'unconfirmed_entries', v_unconfirmed,
    'classification_conflicts', v_conflicts, 'opening_check', v_opening,
    'max_level', v_max, 'warnings', v_warn);
end $$;

-- ------------------------------------------------------------------ filter values
create or replace function acc_fr_dimensions() returns jsonb language plpgsql stable as $$
declare v jsonb;
begin
  select jsonb_build_object(
    -- the old ERP's branches seen in the ledger, and every branch a native warehouse is linked to (named after it)
    'branches', coalesce((
      select jsonb_agg(jsonb_build_object('id', b.id, 'name', coalesce(
                 (select max(e.branch_name) from erp_smartlife_journal_entries e where e.branch_id = b.id and coalesce(e.branch_name, '') <> ''),
                 (select max(w.name) from acc_fr_warehouse_links k join inv_warehouses w on w.id = k.warehouse_id where k.source_branch_id = b.id)),
               'lines', b.n) order by b.id)
        from (select x.id, sum(x.n) as n from (
                select l.branch_id as id, count(*) as n from acc_fr_ledger_lines l where l.branch_id is not null group by l.branch_id
                union all select k.source_branch_id, 0 from acc_fr_warehouse_links k) x group by x.id) b), '[]'::jsonb),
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
    -- native warehouses not linked to an old ERP branch (a linked one is the same place as its branch above)
    'warehouses', coalesce((select jsonb_agg(jsonb_build_object('id', w.id::text, 'name', w.name) order by w.name)
                              from inv_warehouses w where not exists (select 1 from acc_fr_warehouse_links k where k.warehouse_id = w.id)), '[]'::jsonb),
    'company', (select jsonb_build_object('name', company_name, 'name_ar', company_name_ar) from acc_settings order by updated_at limit 1),
    'equity_accounts', coalesce((select jsonb_agg(jsonb_build_object('account_code', a.account_code, 'name', a.name, 'name_ar', a.name_ar) order by a.account_code collate "C")
                                   from acc_fr_accounts() a where a.section = 'equity' and a.is_postable and a.in_chart and a.is_active), '[]'::jsonb),
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1),
    'fiscal_year_start', coalesce(nullif((select fiscal_year_start from acc_settings limit 1), ''), '01-01'))
    into v;
  return v;
end $$;

-- ------------------------------------------------------------------ fiscal-year closing: PREVIEW ONLY
-- This release writes nothing for a closing. The preview shows the entry that would move every revenue and expense
-- account's balance into an equity account, and every reason that entry could not be approved yet. Approval (with
-- chronological order, a closed-year posting lock, idempotency and audit) comes in a later release.
create or replace function acc_fy_year_bounds(p_fiscal_year integer) returns jsonb language plpgsql stable as $$
declare v_mmdd text; v_start date;
begin
  if p_fiscal_year is null or p_fiscal_year < 1900 or p_fiscal_year > 2200 then raise exception 'ACC:INVALID_FISCAL_YEAR'; end if;
  v_mmdd := coalesce(nullif((select fiscal_year_start from acc_settings limit 1), ''), '01-01');
  v_start := acc_fiscal_year_start(make_date(p_fiscal_year, split_part(v_mmdd, '-', 1)::integer, split_part(v_mmdd, '-', 2)::integer));
  return jsonb_build_object('fiscal_year', p_fiscal_year, 'year_start', v_start, 'year_end', ((v_start + interval '1 year')::date - 1));
end $$;

-- Closing lines come only from accounts that are revenue or expense by their TYPE (or untyped under a revenue or expense
-- heading); a presentation section never moves an asset, liability or equity balance. The receiving account must be an
-- active posting account under an equity heading whose type is Equity or not set yet.
create or replace function acc_fy_close_preview(p_fiscal_year integer, p_equity_code text) returns jsonb language plpgsql stable as $$
declare
  b jsonb; v_start date; v_end date; v_cut date; v_eq record; v_lines jsonb; v_net numeric; v_tb jsonb; v_info jsonb := '[]'::jsonb;
  v_unclassified jsonb; v_mismatch jsonb; v_open_pl jsonb;
  pl_sections text[] := array['sales', 'sales_returns', 'sales_discounts', 'cost_of_sales', 'purchase_returns', 'purchase_discounts',
                              'inventory_adjustments', 'ga_expenses', 'selling_expenses', 'other_expenses', 'other_income'];
begin
  b := acc_fy_year_bounds(p_fiscal_year);
  v_start := (b->>'year_start')::date; v_end := (b->>'year_end')::date;
  select cutover_date into v_cut from acc_settings order by updated_at limit 1;
  select a.account_code, a.account_id, a.name, a.section, a.is_postable, a.is_active, a.account_type into v_eq
    from acc_fr_accounts() a where a.account_code = btrim(coalesce(p_equity_code, '')) and a.in_chart;
  if not found then raise exception 'ACC:EQUITY_ACCOUNT_REQUIRED'; end if;
  if v_eq.section <> 'equity' or not v_eq.is_postable or not v_eq.is_active or coalesce(v_eq.account_type, 'Equity') <> 'Equity' then
    raise exception 'ACC:INVALID_EQUITY_ACCOUNT';
  end if;

  v_tb := acc_fr_trial_balance(v_start, v_end, '{}'::jsonb);
  with r as (select x, (x->>'own_opening')::numeric as o, (x->>'own_debit')::numeric as d, (x->>'own_credit')::numeric as c
               from jsonb_array_elements(v_tb->'rows') x where (x->>'matched')::boolean),
  pl as (select x->>'account_code' as code, x->>'name' as name, nullif(x->>'account_id', '')::uuid as account_id, o + d - c as bal
           from r where x->>'section' = any(pl_sections) and coalesce(x->>'account_type', 'untyped') in ('Revenue', 'Expense', 'untyped')
             and round(o + d - c, 4) <> 0)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', code, 'account_id', account_id, 'name', name,
                    'debit', greatest(-round(bal, 4), 0), 'credit', greatest(round(bal, 4), 0)) order by code collate "C"), '[]'::jsonb),
         coalesce(sum(round(bal, 4)), 0)
    into v_lines, v_net
    from pl;
  select coalesce(jsonb_agg(x->>'account_code' order by x->>'account_code'), '[]'::jsonb) into v_unclassified
    from jsonb_array_elements(v_tb->'rows') x
   where (x->>'matched')::boolean and x->>'section' = 'unclassified'
     and round((x->>'own_opening')::numeric + (x->>'own_debit')::numeric - (x->>'own_credit')::numeric, 4) <> 0;
  -- accounts whose type and heading disagree: shown (and closed or not) by their type, listed until an exception exists
  select coalesce(jsonb_agg(x->>'account_code' order by x->>'account_code'), '[]'::jsonb) into v_mismatch
    from jsonb_array_elements(v_tb->'classification_conflicts') x;
  select coalesce(jsonb_agg(x->>'account_code' order by x->>'account_code'), '[]'::jsonb) into v_open_pl
    from jsonb_array_elements(v_tb->'rows') x
   where (x->>'matched')::boolean and x->>'section' = any(pl_sections) and round((x->>'own_opening')::numeric, 4) <> 0;

  if v_net <> 0 then
    v_lines := v_lines || jsonb_build_array(jsonb_build_object('account_code', v_eq.account_code, 'account_id', v_eq.account_id, 'name', v_eq.name,
                 'debit', greatest(v_net, 0), 'credit', greatest(-v_net, 0), 'equity', true));
  end if;

  if v_cut is null or v_end < v_cut then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'YEAR_KEPT_IN_SMARTLIFE'));
  end if;
  if not coalesce((v_tb->'ledger_check'->>'balanced')::boolean, false) then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'LEDGER_NOT_BALANCED', 'difference', v_tb->'ledger_check'->'difference'));
  end if;
  if not coalesce((v_tb->'ledger_check'->>'all_lines_represented')::boolean, false) then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'LINES_NOT_REPRESENTED'));
  end if;
  if v_tb->'warnings' ? 'OPENING_ENTRY_MISSING' then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'OPENING_ENTRY_MISSING'));
  end if;
  if jsonb_array_length(v_open_pl) > 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'EARLIER_YEAR_NOT_CLOSED', 'accounts', v_open_pl));
  end if;
  if jsonb_array_length(v_unclassified) > 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'UNCLASSIFIED_ACCOUNTS', 'accounts', v_unclassified));
  end if;
  if jsonb_array_length(v_mismatch) > 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'TYPE_SECTION_MISMATCH', 'accounts', v_mismatch));
  end if;
  if coalesce((v_tb->'unconfirmed_entries'->>'entries')::integer, 0) > 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'UNCONFIRMED_ENTRIES', 'entries', v_tb->'unconfirmed_entries'->'entries'));
  end if;
  if coalesce((v_tb->'uneven_entries'->>'entries')::integer, 0) > 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'UNEVEN_ENTRIES', 'entries', v_tb->'uneven_entries'->'entries'));
  end if;
  if coalesce((v_tb->'entries_without_lines'->>'entries')::integer, 0) > 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'ENTRIES_WITHOUT_LINES', 'entries', v_tb->'entries_without_lines'->'entries'));
  end if;
  if coalesce((v_tb->'opening_check'->>'applicable')::boolean, false) and not coalesce((v_tb->'opening_check'->>'carries_forward')::boolean, false) then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'OPENING_NOT_CARRIED', 'accounts', v_tb->'opening_check'->'unexplained'));
  end if;
  if coalesce((v_tb->'excluded_entries'->>'entries')::integer, 0) > 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'EXCLUDED_ENTRIES', 'entries', v_tb->'excluded_entries'->'entries'));
  end if;
  if jsonb_array_length(v_lines) = 0 then
    v_info := v_info || jsonb_build_array(jsonb_build_object('code', 'NOTHING_TO_CLOSE'));
  end if;

  return jsonb_build_object('fiscal_year', p_fiscal_year, 'year_start', v_start, 'year_end', v_end, 'cutover_date', v_cut,
    'equity_account', jsonb_build_object('account_code', v_eq.account_code, 'account_id', v_eq.account_id, 'name', v_eq.name),
    'lines', v_lines, 'net_result', -v_net,
    'total_debit', (select coalesce(sum((x->>'debit')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'total_credit', (select coalesce(sum((x->>'credit')::numeric), 0) from jsonb_array_elements(v_lines) x),
    'ledger_check', v_tb->'ledger_check', 'excluded_entries', v_tb->'excluded_entries', 'unconfirmed_entries', v_tb->'unconfirmed_entries',
    'blockers', v_info, 'approval_available', false);
end $$;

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

-- Which part of the captured log has been imported completely: one row per operation and capture period, written by the
-- import with the capture's own row count. A period counts as covered only when every captured row was imported.
create table if not exists acc_source_stock_coverage (
  id             uuid primary key default gen_random_uuid(),
  source_system  text not null default 'smartlife',
  operation      text not null check (operation in ('stock_import', 'stock_exchange', 'stock_transfer_report', 'refunding', 'opening_balance')),
  date_from      date not null,
  date_to        date not null check (date_to >= date_from),
  rows_expected  integer not null check (rows_expected >= 0),
  rows_imported  integer not null check (rows_imported >= 0),
  capture_file   text not null,
  imported_at    timestamptz not null default now(),
  imported_by    uuid,
  unique (source_system, operation, date_from, date_to)
);
alter table acc_source_stock_coverage enable row level security;

-- A native warehouse that is the same place as an old ERP branch (SmartLife ids '1', '2'): both sources then share one
-- stock key, so a warehouse filter sees the imported history and the native movements together.
create table if not exists acc_fr_warehouse_links (
  warehouse_id     uuid primary key references inv_warehouses(id),
  source_branch_id text not null,
  note             text,
  updated_at       timestamptz not null default now(),
  updated_by       uuid
);
alter table acc_fr_warehouse_links enable row level security;

-- The periods of the old ERP's stock operations that are not covered by a complete import, for a report up to p_to:
-- every calendar year from the first imported document or ledger entry up to p_to (and before the cutover date). The
-- capture reports are company-wide (all warehouses in one report), so coverage is per operation and period; adjoining
-- capture periods are combined (range union). Opening balances are an expected operation too.
create or replace function acc_fr_stock_log_gaps(p_to date) returns jsonb language plpgsql stable as $$
declare v_cut date; v_first date; v_last date; v_out jsonb;
begin
  select cutover_date into v_cut from acc_settings order by updated_at limit 1;
  select least((select min(record_date) from erp_financial_source_records where record_type in ('purchase_invoice', 'sales_invoice')),
               (select min(entry_date) from erp_smartlife_journal_entries where tenant_id = 'alfarooque' and source_system = 'smartlife'))
    into v_first;
  if v_first is null then return '[]'::jsonb; end if;
  v_last := least(p_to, coalesce(v_cut - 1, p_to));
  if v_last < v_first then return '[]'::jsonb; end if;
  with cov as (
    select c.operation, range_agg(daterange(c.date_from, c.date_to, '[]')) as r
      from acc_source_stock_coverage c
     where c.source_system = 'smartlife' and c.rows_imported >= c.rows_expected
     group by c.operation)
  select coalesce(jsonb_agg(jsonb_build_object('operation', o.op, 'year', y.y) order by y.y, o.op), '[]'::jsonb) into v_out
    from generate_series(extract(year from v_first)::integer, extract(year from v_last)::integer) as y(y)
    cross join unnest(array['opening_balance', 'stock_import', 'stock_exchange', 'stock_transfer_report']) as o(op)
    left join cov on cov.operation = o.op
   where not coalesce(cov.r @> daterange(greatest(make_date(y.y, 1, 1), v_first), least(make_date(y.y, 12, 31), v_last), '[]'), false);
  return v_out;
end $$;

-- The product a captured row names: its resolved id, else the product with that old ERP id, else the one with that code.
create or replace function acc_fr_log_product_id(p_product_id uuid, p_source_system text, p_source_product_id text, p_code text)
returns uuid language sql stable as $$
  select coalesce(p_product_id,
    (select x.id from inv_products x where x.source_system = p_source_system and x.source_record_id = p_source_product_id order by x.id limit 1),
    (select x.id from inv_products x where x.sku = p_code order by x.id limit 1));
$$;

-- Every stock movement of one product (or all products): one shape whatever the source.
--   qty_in / qty_out are never both non-zero. kind says how the row is valued:
--     in rows:  'cost' (brings its own cost; null = unknown), 'return' (at the running average), 'transfer' (an internal
--               transfer: the destination takes the source's average and its uncertainty)
--     out rows: 'issue', 'transfer', 'reversal' (a deleted goods receipt: takes out its own cost, like
--               inv_delete_goods_receipt)
--   pair_key ties the two legs of a transfer. branch_id is one key per place (a native warehouse linked to an old ERP
--   branch uses the branch id). move_date is the business date of the document (receipt, issue, transfer date), the
--   recording time is kept in move_at for order. A native receipt recorded at cost 0 is a receipt without a cost (the
--   inventory writer stores an omitted cost as 0), so its cost is unknown. Native opening-stock receipts
--   (reference_type 'opening_stock') restate the historical closing and are left out, like the native opening journal.
create or replace function acc_fr_stock_movements(p_product uuid default null)
returns table (src text, move_key text, product_id uuid, move_date date, move_at timestamptz, move_type text, qty_in numeric, qty_out numeric,
               price numeric, cost numeric, kind text, pair_key text, branch_id text, branch_name text, doc_kind text, doc_id text, doc_ref text, created_by text)
language plpgsql stable as $$
declare v_cut date;
begin
  select cutover_date into v_cut from acc_settings order by updated_at limit 1;
  return query
  -- native: inv_stock_movements as written by inv_stock_apply (every row carries the unit cost it was valued at)
  select 'native'::text, m.id::text, m.product_id,
         coalesce(case m.reference_type when 'goods_receipt' then gr.receipt_date when 'goods_issue' then gi.issue_date when 'stock_transfer' then tr.transfer_date end,
                  (m.created_at at time zone 'Asia/Riyadh')::date),
         m.created_at, m.movement_type,
         case when m.movement_type in ('receipt', 'transfer_in', 'adjustment_in', 'return_in') then m.qty else 0::numeric end,
         case when m.movement_type in ('receipt', 'transfer_in', 'adjustment_in', 'return_in') then 0::numeric else m.qty end,
         m.unit_cost, case when m.movement_type = 'receipt' and m.unit_cost = 0 then null else m.unit_cost end,
         case when m.movement_type = 'transfer_in' then 'transfer' when m.movement_type = 'return_in' then 'return'
              when m.movement_type in ('receipt', 'adjustment_in') then 'cost'
              when m.movement_type = 'transfer_out' then 'transfer'
              when m.movement_type = 'adjustment_out' and m.reference_type = 'goods_receipt_deleted' then 'reversal'
              else 'issue' end,
         case when m.movement_type in ('transfer_in', 'transfer_out') then 'native:' || coalesce(m.reference_id::text, m.reference, '') || ':' || m.product_id::text end,
         coalesce(k.source_branch_id, m.warehouse_id::text), w.name, coalesce(m.reference_type, 'stock_movement'), m.reference_id::text, m.reference, u.email
    from inv_stock_movements m
    left join inv_warehouses w on w.id = m.warehouse_id
    left join acc_fr_warehouse_links k on k.warehouse_id = m.warehouse_id
    left join platform_users u on u.id = m.created_by
    left join inv_goods_receipts gr on m.reference_type = 'goods_receipt' and gr.id = m.reference_id
    left join inv_goods_issues gi on m.reference_type = 'goods_issue' and gi.id = m.reference_id
    left join inv_stock_transfers tr on m.reference_type = 'stock_transfer' and tr.id = m.reference_id
   where m.product_id is not null and (p_product is null or m.product_id = p_product)
     and coalesce(m.reference_type, '') <> 'opening_stock'
     and (v_cut is null or coalesce(case m.reference_type when 'goods_receipt' then gr.receipt_date when 'goods_issue' then gi.issue_date
                                                           when 'stock_transfer' then tr.transfer_date end,
                                      (m.created_at at time zone 'Asia/Riyadh')::date) >= v_cut)
  union all
  -- the old ERP's captured log (issues, receipts, transfers); returns repeated from documents are document_backed
  select 'smartlife_log'::text, s.row_key, p.id, s.movement_date, s.movement_at,
         case s.operation when 'stock_import' then 'stock_receipt' when 'stock_exchange' then 'stock_issue'
                          when 'stock_transfer_report' then case when s.qty_in > 0 then 'transfer_in' else 'transfer_out' end
                          else coalesce(s.operation_type, s.operation) end,
         s.qty_in, s.qty_out, s.unit_cost, case when s.qty_in > 0 then s.unit_cost end,
         case when s.operation = 'stock_transfer_report' then 'transfer' when s.qty_in > 0 then 'cost' else 'issue' end,
         case when s.operation = 'stock_transfer_report' then 'log:' || regexp_replace(s.row_key, ':(out|in)$', '') end,
         s.branch_id, s.branch_name, s.operation, s.document_id, s.document_reference, s.created_by_name
    from acc_source_stock_movements s
    join inv_products p on p.id = acc_fr_log_product_id(s.product_id, s.source_system, s.source_product_id, s.product_code)
   where not s.document_backed and (p_product is null or p.id = p_product) and (v_cut is null or s.movement_date < v_cut)
     -- only completed movements; a transfer leg counts only with its counterpart: same product, same quantity, the
     -- opposite direction, the same day, also completed and eligible
     and (case when s.operation = 'stock_transfer_report'
               then s.status = 'completed'
                    and exists (select 1 from acc_source_stock_movements t
                                 where t.source_system = s.source_system and t.operation = 'stock_transfer_report' and t.status = 'completed'
                                   and not t.document_backed
                                   and t.row_key = regexp_replace(s.row_key, ':(out|in)$', '') || case when s.qty_in > 0 then ':out' else ':in' end
                                   and t.movement_date = s.movement_date
                                   and t.qty_in = s.qty_out and t.qty_out = s.qty_in
                                   and acc_fr_log_product_id(t.product_id, t.source_system, t.source_product_id, t.product_code)
                                       = acc_fr_log_product_id(s.product_id, s.source_system, s.source_product_id, s.product_code)
                                   and (v_cut is null or t.movement_date < v_cut))
               else coalesce(s.status, 'completed') = 'completed' end)
  union all
  -- the item lines of the imported purchase and sales documents (purchases, sales and their returns)
  select 'smartlife_document'::text, r.record_type || ':' || r.external_id || ':' || i.ord, p.id, r.record_date,
         case when coalesce(r.raw_payload->>'date', '') ~ '^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}' then ((r.raw_payload->>'date')::timestamp at time zone 'Asia/Riyadh') end,
         case when r.record_type = 'purchase_invoice' then case when q.qty >= 0 then 'purchase' else 'purchase_return' end
              else case when q.qty >= 0 then 'sale' else 'sale_return' end end,
         case when (r.record_type = 'purchase_invoice') = (q.qty >= 0) then abs(q.qty) else 0::numeric end,
         case when (r.record_type = 'purchase_invoice') = (q.qty >= 0) then 0::numeric else abs(q.qty) end,
         q.price,
         case when r.record_type = 'purchase_invoice' and q.qty > 0 then q.price end,
         case when r.record_type = 'purchase_invoice' and q.qty > 0 then 'cost' when r.record_type = 'sales_invoice' and q.qty < 0 then 'return' else 'issue' end,
         null::text,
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

-- A warehouse filter as given (an old ERP branch id, or a native warehouse id) -> the one key of that place.
create or replace function acc_fr_branch_key(p_branch text) returns text language sql stable as $$
  select case when nullif(btrim(coalesce(p_branch, '')), '') is null then null
              else coalesce((select k.source_branch_id from acc_fr_warehouse_links k where k.warehouse_id::text = btrim(p_branch)), btrim(p_branch)) end;
$$;

-- The valuation engine: every movement up to p_to in date order with the balance after it. State is kept per product
-- AND warehouse, as the inventory writer keeps inv_stock: moving average on every increase (rounded to 4 decimals), a
-- deleted receipt takes out its own cost, a transfer moves the source's average and its uncertainty to the destination
-- in one step. A warehouse holding units of unknown cost has no value until those units have left. The company figure
-- is the sum over warehouses (value = sum of quantity x average). With p_branch every warehouse is still read (a transfer
-- into it needs its source's state) and only that warehouse's rows and balance are returned.
create or replace function acc_fr_valuation(p_product uuid, p_to date, p_branch text default null)
returns table (product_id uuid, src text, move_key text, move_date date, move_at timestamptz, move_type text, qty_in numeric, qty_out numeric,
               price numeric, branch_id text, branch_name text, doc_kind text, doc_id text, doc_ref text, created_by text,
               internal boolean, bal_qty numeric, bal_value numeric, bal_avg numeric, bal_unknown boolean, last_cost numeric, seq bigint,
               seq_uncertain boolean, negative_warehouses integer)
language plpgsql stable as $$
declare
  v_branch text := acc_fr_branch_key(p_branch); v_seq bigint := 0;
  r record; cur uuid; st jsonb; pend jsonb; b jsonb; k text; q numeric; a numeric; u boolean; nq numeric; srcst jsonb;
  tq numeric; tv numeric; tu boolean; lc numeric; inq numeric; inc numeric; inu boolean; e record; tn integer;
  su boolean; day_pairs jsonb; day_key text;
begin
  cur := null;
  for r in select m.* from acc_fr_stock_movements(p_product) m
            where m.move_date <= p_to
            order by m.product_id, m.move_date, m.move_at nulls first, (m.qty_in > 0 and m.kind = 'transfer'), m.src, m.move_key loop
    if cur is distinct from r.product_id then
      cur := r.product_id; st := '{}'::jsonb; pend := '{}'::jsonb; lc := null; su := false; day_pairs := '{}'::jsonb;
    end if;
    -- two or more transfers of this product on one day without a recorded time: their order, and so the averages they
    -- carry, is not known. The valuation from then on is shown as uncertain instead of guessed.
    if r.kind = 'transfer' and r.pair_key is not null and r.move_at is null then
      day_key := r.move_date::text;
      day_pairs := jsonb_set(day_pairs, array[day_key], coalesce(day_pairs->day_key, '{}'::jsonb) || jsonb_build_object(r.pair_key, true));
      if (select count(*) from jsonb_object_keys(day_pairs->day_key)) > 1 then su := true; end if;
    end if;
    k := coalesce(r.branch_id, '');
    b := coalesce(st->k, jsonb_build_object('q', 0, 'a', null, 'u', false));
    q := (b->>'q')::numeric; a := (b->>'a')::numeric; u := (b->>'u')::boolean;
    if r.qty_in > 0 then
      inq := r.qty_in; inc := r.cost; inu := false;
      if r.kind = 'transfer' then
        srcst := case when r.pair_key is not null then pend->r.pair_key end;
        if srcst is not null then                                   -- the source leg was read: its average and uncertainty
          inc := (srcst->>'a')::numeric; inu := (srcst->>'u')::boolean or inc is null;
          pend := pend - r.pair_key;
        elsif inc is null then inu := true; end if;                 -- a leg from a warehouse outside the filter, no cost
      elsif r.kind = 'return' then
        inc := a; inu := a is null;                                 -- back at the running average
      elsif inc is null then
        inu := true;                                                -- received without a cost
      end if;
      if inc is not null and not inu then
        a := case when q <= 0 or a is null then inc else round((q * a + inq * inc) / (q + inq), 4) end;
        if r.kind = 'cost' then lc := inc; end if;
      end if;
      if inu then u := true; end if;
      q := q + inq;
    elsif r.qty_out > 0 then
      if r.kind = 'transfer' and r.pair_key is not null then
        pend := pend || jsonb_build_object(r.pair_key, jsonb_build_object('a', a, 'u', u and q > 0));
      elsif r.kind = 'reversal' and r.cost is not null and a is not null then
        nq := q - r.qty_out;                                        -- inv_delete_goods_receipt: value less the receipt's own cost
        a := case when nq > 0 then round(greatest(q * a - r.qty_out * r.cost, 0) / nq, 4) else a end;
      end if;
      q := q - r.qty_out;
    end if;
    if q <= 0 then u := false; end if;                              -- every unit of unknown cost has left this warehouse
    st := st || jsonb_build_object(k, jsonb_build_object('q', q, 'a', a, 'u', u));
    if v_branch is not null and r.branch_id is distinct from v_branch then continue; end if;
    -- the company (or the filtered warehouse) after this movement
    tq := 0; tv := 0; tu := false; tn := 0;
    for e in select (x.value->>'q')::numeric as eq, (x.value->>'a')::numeric as ea, (x.value->>'u')::boolean as eu
               from jsonb_each(st) x where v_branch is null or x.key = v_branch loop
      tq := tq + e.eq;
      if e.eq < 0 then tn := tn + 1; end if;
      if e.eq <> 0 and (e.eu or e.ea is null) then tu := true; elsif e.eq <> 0 then tv := tv + e.eq * e.ea; end if;
    end loop;
    product_id := r.product_id; src := r.src; move_key := r.move_key; move_date := r.move_date; move_at := r.move_at; move_type := r.move_type;
    qty_in := r.qty_in; qty_out := r.qty_out; price := r.price; branch_id := r.branch_id; branch_name := r.branch_name;
    doc_kind := r.doc_kind; doc_id := r.doc_id; doc_ref := r.doc_ref; created_by := r.created_by;
    -- an internal transfer leg moves stock between warehouses: not company incoming or outgoing
    internal := v_branch is null and r.kind = 'transfer' and r.pair_key is not null;
    bal_qty := tq; bal_unknown := tu; bal_value := case when tu then null else tv end;
    bal_avg := case when tu then null when tq > 0 then tv / tq else a end;
    last_cost := lc;
    v_seq := v_seq + 1; seq := v_seq;                               -- the processing order (the balance is after this row)
    seq_uncertain := su; negative_warehouses := tn;
    return next;
  end loop;
end $$;

-- Products balances. p_filters: {branch, category, brand, unit, category_type, search, non_zero (true|false)}
-- Quantities keep full precision through the valuation; money is rounded after the multiplication; the footer adds the
-- rounded figures the rows show.
create or replace function acc_fr_product_balances(p_from date, p_to date, p_filters jsonb default '{}'::jsonb) returns jsonb
language plpgsql stable as $$
declare
  f jsonb := coalesce(p_filters, '{}'::jsonb);
  v_branch text := acc_fr_branch_key(f->>'branch');
  v_nonzero boolean := lower(coalesce(f->>'non_zero', '')) in ('true', '1', 'yes');
  v_search text := nullif(btrim(coalesce(f->>'search', '')), '');
  v_rows jsonb := '[]'::jsonb; v_totals jsonb; v_sources jsonb; v_gaps jsonb;
begin
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  if length(coalesce(v_search, '')) > 100 then raise exception 'ACC:INVALID_FILTER'; end if;
  with v as (select * from acc_fr_valuation(null, p_to, v_branch)),
  agg as (
    select v.product_id,
           coalesce(sum(v.qty_in - v.qty_out) filter (where v.move_date < p_from), 0) as opening,
           coalesce(sum(v.qty_in) filter (where v.move_date >= p_from and not v.internal), 0) as qin,
           coalesce(sum(v.qty_out) filter (where v.move_date >= p_from and not v.internal), 0) as qout,
           count(*) filter (where v.move_date >= p_from) as n
      from v group by v.product_id),
  fin as (
    select distinct on (v.product_id) v.product_id, v.bal_qty, v.bal_value, v.bal_avg, v.bal_unknown, v.last_cost, v.seq_uncertain, v.negative_warehouses
      from v order by v.product_id, v.seq desc),
  p as (
    select p.id, p.sku, p.name, p.name_ar, p.cost_price, p.selling_price, c.name as category, c.type as category_type, b.name as brand, u.name as unit,
           g.opening as g_open, g.qin as g_in, g.qout as g_out, g.n, l.bal_qty, l.bal_value, l.bal_avg, l.bal_unknown, l.last_cost,
           coalesce(l.seq_uncertain, false) as seq_uncertain, coalesce(l.negative_warehouses, 0) as negative_warehouses, g.product_id is not null as has_movements
      from inv_products p
      left join agg g on g.product_id = p.id
      left join fin l on l.product_id = p.id
      left join inv_categories c on c.id = p.category_id
      left join inv_brands b on b.id = p.brand_id
      left join inv_units u on u.id = p.unit_id
     where (nullif(f->>'category', '') is null or p.category_id::text = f->>'category')
       and (nullif(f->>'brand', '') is null or p.brand_id::text = f->>'brand')
       and (nullif(f->>'unit', '') is null or p.unit_id::text = f->>'unit')
       and (nullif(f->>'category_type', '') is null or c.type = f->>'category_type')
       and (v_search is null or p.sku ilike '%' || v_search || '%' or p.name ilike '%' || v_search || '%' or coalesce(p.name_ar, '') ilike '%' || v_search || '%')),
  x as (
    select p.*, coalesce(p.g_open, 0) as opening_q, coalesce(p.g_in, 0) as in_q, coalesce(p.g_out, 0) as out_q, coalesce(p.bal_qty, 0) as cur_q,
           case when p.seq_uncertain then 'sequence_uncertain' when coalesce(p.bal_unknown, false) then 'uncosted_receipts'
                when p.has_movements and p.bal_value is null then 'no_cost' else 'complete' end as valuation
      from p),
  z as (
    select x.*, round(x.opening_q, 4) as opening, round(x.in_q, 4) as qty_in, round(x.out_q, 4) as qty_out, round(x.cur_q, 4) as current_qty,
           case when x.valuation = 'complete' then round(coalesce(x.bal_value, 0), 4) end as stock_value,
           round(x.cur_q * nullif(x.selling_price, 0), 4) as selling_value
      from x),
  y as (select * from z where not v_nonzero or cur_q <> 0 or opening_q <> 0 or in_q <> 0 or out_q <> 0)
  select coalesce(jsonb_agg(jsonb_build_object(
           'product_id', id, 'code', sku, 'name', name, 'name_ar', name_ar, 'category', category, 'category_type', category_type, 'brand', brand, 'unit', unit,
           'opening_qty', opening, 'qty_in', qty_in, 'qty_out', qty_out, 'current_qty', current_qty,
           'unit_cost', round(nullif(cost_price, 0), 4), 'average_cost', case when valuation = 'complete' then round(bal_avg, 4) end,
           'last_cost', round(last_cost, 4), 'stock_value', stock_value, 'valuation', valuation, 'negative_warehouses', negative_warehouses,
           'selling_price', round(nullif(selling_price, 0), 4), 'selling_value', selling_value,
           'movements', coalesce(n, 0), 'has_movements', has_movements) order by sku collate "C", name), '[]'::jsonb),
         jsonb_build_object('products', count(*), 'opening_qty', coalesce(sum(opening), 0), 'qty_in', coalesce(sum(qty_in), 0),
           'qty_out', coalesce(sum(qty_out), 0), 'current_qty', coalesce(sum(current_qty), 0),
           'stock_value', coalesce(sum(stock_value), 0),
           'stock_value_missing', count(*) filter (where stock_value is null),
           'sequence_uncertain_products', count(*) filter (where valuation = 'sequence_uncertain'),
           'uncosted_products', count(*) filter (where valuation = 'uncosted_receipts'),
           'selling_value', coalesce(sum(selling_value), 0),
           'selling_value_missing', count(*) filter (where cur_q <> 0 and selling_value is null),
           'negative_products', count(*) filter (where cur_q < 0 or negative_warehouses > 0))
    into v_rows, v_totals
    from y;

  v_gaps := acc_fr_stock_log_gaps(p_to);
  select jsonb_build_object(
    'captured_log_rows', (select count(*) from acc_source_stock_movements where not document_backed),
    'captured_log_unresolved', (select count(*) from acc_source_stock_movements s where not s.document_backed and s.product_id is null
                                  and not exists (select 1 from inv_products x where x.sku = s.product_code)
                                  and not exists (select 1 from inv_products x where x.source_system = s.source_system and x.source_record_id = s.source_product_id)),
    'native_rows', (select count(*) from inv_stock_movements where product_id is not null),
    'native_opening_stock_rows', (select count(*) from inv_stock_movements where product_id is not null and reference_type = 'opening_stock'),
    'log_rows_not_counted', (select jsonb_build_object(
        'not_completed', count(*) filter (where coalesce(s.status, 'completed') <> 'completed'),
        'transfer_without_counterpart', count(*) filter (where s.operation = 'stock_transfer_report' and coalesce(s.status, '') = 'completed'
            and not s.document_backed and c.move_key is null
            and acc_fr_log_product_id(s.product_id, s.source_system, s.source_product_id, s.product_code) is not null),
        'product_unresolved', count(*) filter (where acc_fr_log_product_id(s.product_id, s.source_system, s.source_product_id, s.product_code) is null),
        'repeats_a_document', count(*) filter (where s.document_backed))
      from acc_source_stock_movements s
      left join (select m.move_key from acc_fr_stock_movements(null) m where m.src = 'smartlife_log') c on c.move_key = s.row_key),
    'log_gaps', v_gaps, 'log_missing', jsonb_array_length(v_gaps) > 0,
    'cutover_date', (select cutover_date from acc_settings order by updated_at limit 1))
    into v_sources;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to,
    'filters', jsonb_build_object('branch', v_branch, 'category', f->>'category', 'brand', f->>'brand', 'unit', f->>'unit',
                                  'category_type', f->>'category_type', 'search', v_search, 'non_zero', v_nonzero),
    'rows', v_rows, 'totals', v_totals, 'sources', v_sources);
end $$;

-- One product's movements with the balance and moving average cost after each row (company or one warehouse).
create or replace function acc_fr_stock_card(p_product uuid, p_from date, p_to date, p_branch text default null) returns jsonb
language plpgsql stable as $$
declare v_prod jsonb; v_branch text := acc_fr_branch_key(p_branch); v_gaps jsonb; v_open record; v_close record; v_lines jsonb;
begin
  if p_product is null then raise exception 'ACC:PRODUCT_REQUIRED'; end if;
  if p_from is null or p_to is null or p_from > p_to then raise exception 'ACC:INVALID_DATE_RANGE'; end if;
  select jsonb_build_object('product_id', p.id, 'code', p.sku, 'name', p.name, 'name_ar', p.name_ar, 'unit', u.name, 'category', c.name,
                            'unit_cost', nullif(p.cost_price, 0), 'selling_price', nullif(p.selling_price, 0), 'source_record_id', p.source_record_id)
    into v_prod from inv_products p left join inv_units u on u.id = p.unit_id left join inv_categories c on c.id = p.category_id where p.id = p_product;
  if v_prod is null then raise exception 'ACC:PRODUCT_NOT_FOUND'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('src', v.src, 'key', v.move_key, 'date', v.move_date, 'at', v.move_at, 'type', v.move_type,
      'doc_kind', v.doc_kind, 'doc_id', v.doc_id, 'doc_ref', v.doc_ref, 'price', round(v.price, 4), 'qty_in', round(v.qty_in, 4), 'qty_out', round(v.qty_out, 4),
      'internal', v.internal, 'balance', round(v.bal_qty, 4),
      'average_cost', case when v.seq_uncertain then null else round(v.bal_avg, 4) end, 'value', case when v.seq_uncertain then null else round(v.bal_value, 4) end,
      'branch_id', v.branch_id, 'branch_name', v.branch_name, 'created_by', v.created_by)
      order by v.seq) filter (where v.move_date >= p_from), '[]'::jsonb)
    into v_lines
    from acc_fr_valuation(p_product, p_to, v_branch) v;
  select v.bal_qty, v.bal_avg, v.bal_unknown into v_open
    from acc_fr_valuation(p_product, p_from - 1, v_branch) v order by v.seq desc limit 1;
  select v.bal_qty, v.bal_avg, v.bal_unknown, v.seq_uncertain into v_close
    from acc_fr_valuation(p_product, p_to, v_branch) v order by v.seq desc limit 1;
  v_gaps := acc_fr_stock_log_gaps(p_to);
  return jsonb_build_object('product', v_prod, 'date_from', p_from, 'date_to', p_to, 'branch', v_branch,
    'opening_qty', round(coalesce(v_open.bal_qty, 0), 4), 'opening_average_cost', round(v_open.bal_avg, 4),
    'closing_qty', round(coalesce(v_close.bal_qty, 0), 4), 'closing_average_cost', round(v_close.bal_avg, 4),
    'valuation', case when coalesce(v_close.seq_uncertain, false) then 'sequence_uncertain' when coalesce(v_close.bal_unknown, false) then 'uncosted_receipts' else 'complete' end,
    'lines', v_lines, 'log_gaps', v_gaps, 'log_missing', jsonb_array_length(v_gaps) > 0);
end $$;

-- ------------------------------------------------------------------ access
-- Only the server (service role) may read the tables and the view or call these functions.
do $$
declare r text; f text; t text;
begin
  foreach t in array array['acc_fr_ledger_lines', 'acc_fr_account_classes', 'acc_source_stock_movements', 'acc_source_stock_coverage', 'acc_fr_warehouse_links',
                           'acc_fr_posting_evidence', 'acc_fr_classification_exceptions'] loop
    execute format('revoke all on public.%I from public', t);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', t, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant all on public.%I to service_role', t); end if;
  end loop;
  foreach f in array array[
    'acc_fr_posting_class(text,text)', 'acc_fr_scope_lines(date,date,boolean)', 'acc_fr_scope_headers(date,date)', 'acc_fr_section_fits(text,text)',
    'acc_fr_log_product_id(uuid,text,text,text)', 'acc_fr_accounts()', 'acc_fr_trial_balance(date,date,jsonb)', 'acc_fr_opening_check(date)',
    'acc_fr_dimensions()', 'acc_fy_year_bounds(integer)', 'acc_fy_close_preview(integer,text)', 'acc_fr_stock_log_gaps(date)',
    'acc_fr_stock_movements(uuid)', 'acc_fr_branch_key(text)', 'acc_fr_valuation(uuid,date,text)',
    'acc_fr_product_balances(date,date,jsonb)', 'acc_fr_stock_card(uuid,date,date,text)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

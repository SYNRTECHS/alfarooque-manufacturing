-- v35: the financial reports read the imported ledger through acc_fr_ledger_lines and acc_fr_scope_headers. Both called
-- acc_fr_posting_class once per imported entry (an index lookup per call); with 11,245 evidence rows that cost about a
-- second per scan, and a trial balance scans the ledger several times, so it passed the API role's statement timeout.
-- Same meaning, same columns: the latest evidence per entry is read once as a set and joined (hash join, ~40 ms).
-- Additive: replaces one view and one function with identical signatures; no table or data is touched.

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
  left join (select distinct on (x.entry_id) x.entry_id, x.status
               from public.acc_fr_posting_evidence x where x.source_system = 'smartlife'
              order by x.entry_id, x.checked_at desc) ev on ev.entry_id = e.entry_id
 cross join lateral (select case
          when e.posting_status = 'posted' then 'posted'
          when e.posting_status = 'unposted' then 'draft'
          when e.posting_status is not null then 'unknown'
          else case when ev.entry_id is null then 'unconfirmed' when ev.status = 'posted' then 'posted' else 'draft' end end as cls) p
 where l.tenant_id = 'alfarooque' and l.source_system = 'smartlife'
   and p.cls in ('posted', 'unconfirmed');

comment on view public.acc_fr_ledger_lines is
  'v33/v35: ledger lines of the native books (posted) and of the imported SmartLife ledger copy (posted or unconfirmed: posting_class), with branch and cost centre. Read through acc_fr_scope_lines, which applies the cutover rule.';

create or replace function acc_fr_scope_headers(p_from date, p_to date)
returns table (entry_id text, entry_number text, entry_date date, entry_type text, posting_status text, cls text)
language sql stable as $$
  with w as (select acc_report_window(p_from, p_to, 'combined') as j),
  ev as (select distinct on (x.entry_id) x.entry_id, x.status
           from acc_fr_posting_evidence x where x.source_system = 'smartlife'
          order by x.entry_id, x.checked_at desc)
  select e.entry_id, e.entry_number, e.entry_date, e.entry_type, e.posting_status,
         case when e.posting_status = 'posted' then 'posted'
              when e.posting_status = 'unposted' then 'draft'
              when e.posting_status is not null then 'unknown'
              else case when ev.entry_id is null then 'unconfirmed' when ev.status = 'posted' then 'posted' else 'draft' end end
    from erp_smartlife_journal_entries e
    left join ev on ev.entry_id = e.entry_id
    cross join w
   where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife'
     and ((e.entry_type = 'open_dailymove' and e.entry_date >= (w.j->>'imp_open_from')::date and e.entry_date < (w.j->>'imp_open_to')::date)
       or (coalesce(e.entry_type, '') <> 'open_dailymove' and e.entry_date >= (w.j->>'imp_from')::date and e.entry_date < (w.j->>'imp_to')::date));
$$;

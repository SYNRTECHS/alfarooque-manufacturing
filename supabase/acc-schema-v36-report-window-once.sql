-- v36: acc_fr_scope_lines and acc_fr_scope_headers called acc_report_window(...) inside their row filters, so the
-- planner evaluated it again for every candidate row (about 0.8 s per scan, several scans per report). The window bounds
-- are now computed once into variables and the filters use constants. Same rows, same columns, same signatures.
-- Additive: replaces two functions; no table or data is touched.

create or replace function acc_fr_scope_lines(p_from date, p_to date, p_exclude_unconfirmed boolean default false)
returns table (bucket text, src text, entry_key text, entry_date date, entry_no text, entry_kind text, is_opening boolean,
               reference text, entry_description text, source_ref text, account_code text, account_name text,
               line_description text, debit numeric, credit numeric, branch_id text, cost_center_number text,
               cost_center_name text, entry_order numeric, line_key text, posting_class text)
language plpgsql stable as $$
declare
  j jsonb := acc_report_window(p_from, p_to, 'combined');
  v_iof date := (j->>'imp_open_from')::date; v_iot date := (j->>'imp_open_to')::date;
  v_ifr date := (j->>'imp_from')::date; v_isp date := (j->>'imp_split')::date; v_ito date := (j->>'imp_to')::date;
  v_nfr date := (j->>'nat_from')::date; v_nsp date := (j->>'nat_split')::date; v_nto date := (j->>'nat_to')::date;
begin
  return query
  select case
           when l.src = 'native' then case when l.entry_date < v_nsp then 'opening' when l.is_closing then 'closing' else 'movement' end
           when l.is_opening or l.entry_date < v_isp then 'opening'
           else 'movement' end,
         l.src, l.entry_key, l.entry_date, l.entry_no, l.entry_kind, l.is_opening, l.reference, l.entry_description, l.source_ref,
         l.account_code, l.account_name, l.line_description, l.debit, l.credit, l.branch_id, l.cost_center_number,
         l.cost_center_name, l.entry_order, l.line_key, l.posting_class
    from public.acc_fr_ledger_lines l
   where (not p_exclude_unconfirmed or l.posting_class = 'posted')
     and ((l.src = 'native' and l.entry_date >= v_nfr and l.entry_date < v_nto and not l.is_opening)
      or (l.src = 'imported'
          and ((l.is_opening and l.entry_date >= v_iof and l.entry_date < v_iot)
            or (not l.is_opening and l.entry_date >= v_ifr and l.entry_date < v_ito))));
end $$;

create or replace function acc_fr_scope_headers(p_from date, p_to date)
returns table (entry_id text, entry_number text, entry_date date, entry_type text, posting_status text, cls text)
language plpgsql stable as $$
declare
  j jsonb := acc_report_window(p_from, p_to, 'combined');
  v_iof date := (j->>'imp_open_from')::date; v_iot date := (j->>'imp_open_to')::date;
  v_ifr date := (j->>'imp_from')::date; v_ito date := (j->>'imp_to')::date;
begin
  return query
  with ev as (select distinct on (x.entry_id) x.entry_id, x.status
               from acc_fr_posting_evidence x where x.source_system = 'smartlife'
              order by x.entry_id, x.checked_at desc)
  select e.entry_id, e.entry_number, e.entry_date, e.entry_type, e.posting_status,
         case when e.posting_status = 'posted' then 'posted'
              when e.posting_status = 'unposted' then 'draft'
              when e.posting_status is not null then 'unknown'
              else case when ev.entry_id is null then 'unconfirmed' when ev.status = 'posted' then 'posted' else 'draft' end end
    from erp_smartlife_journal_entries e
    left join ev on ev.entry_id = e.entry_id
   where e.tenant_id = 'alfarooque' and e.source_system = 'smartlife'
     and ((e.entry_type = 'open_dailymove' and e.entry_date >= v_iof and e.entry_date < v_iot)
       or (coalesce(e.entry_type, '') <> 'open_dailymove' and e.entry_date >= v_ifr and e.entry_date < v_ito));
end $$;

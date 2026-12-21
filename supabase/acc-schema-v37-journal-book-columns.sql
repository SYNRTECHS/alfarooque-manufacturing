-- v37: the journal book carries what SmartLife's list shows: the branch, Auto or Manual, and the account lines of each
-- entry (up to 40 per entry, for the page being read only). Same signature and the same rows as v32; three keys added to
-- each row. Additive: replaces one function; no table or data is touched.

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
           count(*) as lines, max(l.entry_order) as entry_order, max(l.created_by) as created_by, bool_or(l.is_native_opening) as native_opening,
           max(l.branch_id) as branch_id, max(l.branch_name) as branch_name
      from public.acc_ledger_all_lines l
     where l.entry_date between p_from and p_to
     group by l.src, l.entry_key),
  g as (
    select e.*,
           case when e.src = 'imported' and e.entry_date >= coalesce(v_cut, 'infinity'::date) then 'imported_after_cutover'
                when e.src = 'native' and e.native_opening and e.entry_key is distinct from v_active::text then 'reversed_opening'
                else 'counted' end as grp,
           case when e.entry_kind in ('manual', 'open_dailymove', 'opening_balance', 'opening_balance_reversal', 'year_end_close', 'year_end_close_reversal') then 'manual' else 'auto' end as mode
      from e),
  f as (
    select g.*, g.grp = 'counted' as counted from g
     where (p_src is null or (p_src = 'not_counted' and g.grp <> 'counted') or (p_src in ('native', 'imported') and g.src = p_src))
       and (v_q is null or coalesce(g.entry_no, '') ilike '%' || v_q || '%' or coalesce(g.reference, '') ilike '%' || v_q || '%'
            or coalesce(g.description, '') ilike '%' || v_q || '%'))
  select (select count(*) from f),
         (select coalesce(jsonb_object_agg(grp, n), '{}'::jsonb) from (select grp, count(*) n from f group by grp) c),
         coalesce((select jsonb_agg((to_jsonb(x) - 'native_opening') || jsonb_build_object('accounts', coalesce((
                       select jsonb_agg(jsonb_build_object('account_code', a.account_code, 'name', a.account_name, 'name_ar', a.account_name_ar,
                                                           'debit', a.debit, 'credit', a.credit) order by a.line_seq, a.line_key)
                         from (select * from public.acc_ledger_all_lines z where z.src = x.src and z.entry_key = x.entry_key
                                order by z.line_seq, z.line_key limit 40) a), '[]'::jsonb))
                     order by x.entry_date desc, x.entry_order desc, x.entry_key desc)
                     from (select * from f order by entry_date desc, entry_order desc, entry_key desc
                            limit greatest(1, least(coalesce(p_limit, 50), 500)) offset greatest(0, coalesce(p_offset, 0))) x), '[]'::jsonb)
    into v_total, v_groups, v_rows;
  return jsonb_build_object('date_from', p_from, 'date_to', p_to, 'total', v_total, 'groups', v_groups, 'rows', v_rows, 'cutover_date', v_cut);
end $$;

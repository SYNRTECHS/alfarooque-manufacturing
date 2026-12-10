-- Accounting v17: exception report for imported SmartLife documents whose lines do not add up to their header.
--
-- Additive, read-only. Run after v13. One function, no table.
--
-- For every imported sale and purchase it compares, at SmartLife's own four-decimal precision, the grand total in the
-- header with the sum of the line totals, and names the cause where it can be named:
--   agree            the lines add up to the grand total (within half a halala);
--   header_discount  the lines exceed the grand total by exactly the order-level discount held only in the header;
--   rounding         a difference under SAR 1.00 that is neither of the above (line and header arithmetic rounded
--                    differently in SmartLife);
--   unexplained      anything larger; no_lines / no_header_total when the stored payload lacks them.
-- Nothing is corrected: the stored values are SmartLife's, and the report lists the documents for review.

begin;

create or replace function acc_source_line_exceptions() returns jsonb language sql stable set search_path = public as $$
  with d as (
    select r.record_type, r.external_id, r.source_reference, r.record_date, r.party_name,
           nullif(r.raw_payload->>'grand_total', '')::numeric as grand_total,
           coalesce(nullif(r.raw_payload->>'total_discount', '')::numeric, 0) as header_discount,
           jsonb_array_length(l.items) as line_count,
           (select coalesce(sum(nullif(i->>'total', '')::numeric), 0) from jsonb_array_elements(l.items) i) as lines_total
      from erp_financial_source_records r
      cross join lateral (select case when jsonb_typeof(r.raw_payload->'items') = 'array' then r.raw_payload->'items' else '[]'::jsonb end as items) l
     where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife' and r.record_type in ('sales_invoice', 'purchase_invoice')),
  c as (
    select d.*, d.lines_total - d.grand_total as difference,
           case when d.grand_total is null then 'no_header_total'
                when d.line_count = 0 then 'no_lines'
                when abs(d.lines_total - d.grand_total) < 0.005 then 'agree'
                when abs(d.lines_total - d.grand_total - d.header_discount) < 0.005 then 'header_discount'
                when abs(d.lines_total - d.grand_total) < 1 then 'rounding'
                else 'unexplained' end as cause
      from d)
  select jsonb_build_object(
    'documents', count(*),
    'agree', count(*) filter (where cause = 'agree'),
    'by_cause', coalesce((select jsonb_object_agg(x.cause, x.n) from (select cause, count(*) as n from c where cause <> 'agree' group by cause) x), '{}'::jsonb),
    'net_difference', coalesce(round(sum(difference) filter (where cause <> 'agree'), 4), 0),
    'exceptions', coalesce((select jsonb_agg(to_jsonb(e) order by abs(e.difference) desc nulls first, e.external_id) from (
        select case record_type when 'sales_invoice' then 'invoice' else 'bill' end as doc_type, external_id, source_reference as reference,
               record_date, party_name, grand_total, lines_total, header_discount, difference, line_count, cause
          from c where cause <> 'agree' order by abs(difference) desc nulls first limit 500) e), '[]'::jsonb))
    from c;
$$;

do $$
declare r text;
begin
  execute 'revoke all on function acc_source_line_exceptions() from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function acc_source_line_exceptions() from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant execute on function acc_source_line_exceptions() to service_role; end if;
end $$;

commit;

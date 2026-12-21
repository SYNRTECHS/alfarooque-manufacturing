-- v45: which ledger account a SmartLife party's documents belong to. SmartLife's purchase invoices carry the supplier's
-- account number; its sales invoices carry only the customer id, so the party reconciliation of v44 could not place
-- the open sales invoices on a customer account. This table keeps that link (party id -> ledger account number) as read
-- from SmartLife's customer cards (read-only, 2026-12-22): the 25 customers that have an open or part-paid sales
-- invoice. It is reference data: it changes no document, no balance and no ledger line. The reconciliation function is
-- replaced to use it when the document itself has no account number.
-- Additive: one table with seed rows (idempotent), one function replaced. Nothing is posted.
-- Rollback: re-apply v44 for the function; drop table if exists acc_party_account_links;

create table if not exists acc_party_account_links (
  source_system   text not null,
  party_kind      text not null check (party_kind in ('customer', 'supplier')),
  source_party_id text not null,
  account_code    text not null check (btrim(account_code) <> ''),
  loaded_at       timestamptz not null default now(),
  primary key (source_system, party_kind, source_party_id)
);
alter table acc_party_account_links enable row level security;

insert into acc_party_account_links (source_system, party_kind, source_party_id, account_code) values
  ('smartlife', 'customer', '208', '1020100107'),
  ('smartlife', 'customer', '152', '1020100073'),
  ('smartlife', 'customer', '253', '1020100144'),
  ('smartlife', 'customer', '201', '1020100100'),
  ('smartlife', 'customer', '449', '1020100273'),
  ('smartlife', 'customer', '362', '1020100212'),
  ('smartlife', 'customer', '288', '1020100165'),
  ('smartlife', 'customer', '230', '1020100124'),
  ('smartlife', 'customer', '238', '1020100132'),
  ('smartlife', 'customer', '99', '1020100053'),
  ('smartlife', 'customer', '271', '1020100155'),
  ('smartlife', 'customer', '354', '1020100207'),
  ('smartlife', 'customer', '402', '1020100241'),
  ('smartlife', 'customer', '158', '1020100075'),
  ('smartlife', 'customer', '327', '1020100191'),
  ('smartlife', 'customer', '185', '1020100088'),
  ('smartlife', 'customer', '34', '1020100027'),
  ('smartlife', 'customer', '28', '1020100021'),
  ('smartlife', 'customer', '162', '1020100079'),
  ('smartlife', 'customer', '114', '1020100060'),
  ('smartlife', 'customer', '93', '1020100049'),
  ('smartlife', 'customer', '4', '1020100002'),
  ('smartlife', 'customer', '1', '1020100001'),
  ('smartlife', 'customer', '197', '1020100097'),
  ('smartlife', 'customer', '258', '1020100146')
on conflict (source_system, party_kind, source_party_id) do nothing;

create or replace function acc_report_party_reconciliation(p_side text, p_as_of date) returns jsonb language plpgsql stable as $$
declare v_prefix text; v_doc text; v_rec text; v_sign integer; v_bal jsonb; v_rows jsonb; v_totals jsonb;
begin
  if p_side is null or p_side not in ('payables', 'receivables') then raise exception 'ACC:INVALID_SIDE'; end if;
  if p_as_of is null then raise exception 'ACC:INVALID_DATE'; end if;
  v_prefix := case p_side when 'payables' then '20301' else '10201' end;
  v_doc := case p_side when 'payables' then 'purchase' else 'sale' end;
  v_rec := case p_side when 'payables' then 'purchase_invoice' else 'sales_invoice' end;
  v_sign := case p_side when 'payables' then -1 else 1 end;
  v_bal := acc_ledger_balances(p_as_of, null);
  with led as (
    select e.key as code, (e.value ->> 'balance')::numeric * v_sign as owed
      from jsonb_each(v_bal) e where e.key like v_prefix || '%' and e.key <> v_prefix),
  docs as (
    select coalesce(s.raw_payload ->> 'account_num', l.account_code) as code,
           sum(r.balance_amount) filter (where r.balance_amount > 0) as gross,
           sum(r.balance_amount) filter (where r.balance_amount < 0) as credits,
           sum(r.balance_amount) as net, count(*) as n
      from acc_document_register r
      left join erp_financial_source_records s on r.source = 'smartlife' and s.external_id = r.external_id and s.record_type = v_rec
      left join acc_party_account_links l on l.source_system = 'smartlife' and l.party_kind = 'customer' and v_doc = 'sale' and l.source_party_id = s.raw_payload ->> 'customer_id'
     where r.doc_type = v_doc and r.in_totals and r.doc_date <= p_as_of and round(r.balance_amount, 2) <> 0
     group by 1),
  j as (
    select coalesce(led.code, docs.code) as code, coalesce(led.owed, 0) as ledger_owed, coalesce(docs.gross, 0) as docs_gross,
           coalesce(docs.credits, 0) as docs_credits, coalesce(docs.net, 0) as docs_net, coalesce(docs.n, 0) as doc_count
      from led full join docs on docs.code = led.code),
  k as (
    select j.*, round(j.ledger_owed - j.docs_net, 4) as difference, c.name, c.name_ar
      from j left join acc_chart_of_accounts c on c.account_code = j.code
     where abs(j.ledger_owed) >= 0.005 or abs(j.docs_net) >= 0.005)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', k.code, 'name', k.name, 'name_ar', k.name_ar, 'ledger_owed', round(k.ledger_owed, 4),
           'docs_gross', round(k.docs_gross, 4), 'docs_credits', round(k.docs_credits, 4), 'docs_net', round(k.docs_net, 4), 'doc_count', k.doc_count,
           'difference', k.difference) order by abs(k.difference) desc, k.code), '[]'::jsonb),
         jsonb_build_object('ledger_owed', round(coalesce(sum(k.ledger_owed), 0), 4), 'docs_gross', round(coalesce(sum(k.docs_gross), 0), 4),
           'docs_credits', round(coalesce(sum(k.docs_credits), 0), 4), 'docs_net', round(coalesce(sum(k.docs_net), 0), 4),
           'difference', round(coalesce(sum(k.difference), 0), 4), 'parties', count(*), 'parties_with_difference', count(*) filter (where abs(k.difference) >= 0.005),
           'documents', coalesce(sum(k.doc_count), 0), 'documents_without_account', coalesce(sum(k.doc_count) filter (where k.code is null), 0))
    into v_rows, v_totals from k;
  return jsonb_build_object('side', p_side, 'as_of', p_as_of, 'rows', v_rows, 'totals', v_totals);
end $$;

do $$
declare r text; f text;
begin
  execute 'revoke all on public.acc_party_account_links from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.acc_party_account_links from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant select, insert, update on public.acc_party_account_links to service_role; end if;
  foreach f in array array['acc_report_party_reconciliation(text, date)'] loop
    execute format('revoke all on function public.%s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.%s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function public.%s to service_role', f); end if;
  end loop;
end $$;

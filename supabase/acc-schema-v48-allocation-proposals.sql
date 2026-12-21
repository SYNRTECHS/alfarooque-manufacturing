-- v48: inputs for allocation proposals. A payment or advance that the ledger knows and the open documents do not (see the
-- party reconciliation, v44) can be allocated to the documents it settled. This function only READS what the proposal
-- needs, for one side (payables = purchase invoices, receivables = sales invoices):
--   documents       the open documents (positive balance), each placed on its ledger account the way v44/v45 do
--   reference_gaps  documents where the payments SmartLife itself linked to them by reference add up to more than the
--                   document shows as paid: the strongest evidence there is, with the vouchers behind it
-- Nothing is allocated, adjusted or posted here: allocating is an accounting decision taken document by document in the
-- voucher allocation screen. Additive: one read-only function. Rollback: drop function if exists acc_report_allocation_inputs(text, date);

create or replace function acc_report_allocation_inputs(p_side text, p_as_of date) returns jsonb language plpgsql stable as $$
declare v_doc text; v_rec text; v_pay_type text; v_dir text; v_docs jsonb; v_gaps jsonb;
begin
  if p_side is null or p_side not in ('payables', 'receivables') then raise exception 'ACC:INVALID_SIDE'; end if;
  if p_as_of is null then raise exception 'ACC:INVALID_DATE'; end if;
  v_doc := case p_side when 'payables' then 'purchase' else 'sale' end;
  v_rec := case p_side when 'payables' then 'purchase_invoice' else 'sales_invoice' end;
  v_pay_type := case p_side when 'payables' then 'bill' else 'invoice' end;
  v_dir := case p_side when 'payables' then 'out' else 'in' end;
  with d as (
    select coalesce(s.raw_payload ->> 'account_num', l.account_code) as account_code, r.number, r.doc_date, r.balance_amount, r.paid_amount, r.total_amount, r.external_id, r.party
      from acc_document_register r
      left join erp_financial_source_records s on r.source = 'smartlife' and s.external_id = r.external_id and s.record_type = v_rec
      left join acc_party_account_links l on l.source_system = 'smartlife' and l.party_kind = 'customer' and v_doc = 'sale' and l.source_party_id = s.raw_payload ->> 'customer_id'
     where r.doc_type = v_doc and r.in_totals and r.doc_date <= p_as_of and round(r.balance_amount, 2) > 0)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', d.account_code, 'number', d.number, 'doc_date', d.doc_date, 'balance', round(d.balance_amount, 4),
           'paid', round(coalesce(d.paid_amount, 0), 4), 'total', round(coalesce(d.total_amount, 0), 4), 'party', d.party) order by d.account_code, d.doc_date, d.number), '[]'::jsonb)
    into v_docs from d;
  with d as (
    select coalesce(s.raw_payload ->> 'account_num', l.account_code) as account_code, r.number, r.balance_amount, coalesce(r.paid_amount, 0) as paid_amount
      from acc_document_register r
      left join erp_financial_source_records s on r.source = 'smartlife' and s.external_id = r.external_id and s.record_type = v_rec
      left join acc_party_account_links l on l.source_system = 'smartlife' and l.party_kind = 'customer' and v_doc = 'sale' and l.source_party_id = s.raw_payload ->> 'customer_id'
     where r.doc_type = v_doc and r.in_totals and r.doc_date <= p_as_of and round(r.balance_amount, 2) > 0),
  p as (
    select x.document_reference as number, sum(x.amount) as linked,
           jsonb_agg(jsonb_build_object('voucher_number', x.voucher_number, 'date', x.payment_date::date, 'amount', x.amount, 'method', x.payment_method) order by x.payment_date) as payments
      from acc_source_payments x
     where x.doc_type = v_pay_type and x.direction = v_dir and x.document_reference is not null and x.payment_date::date <= p_as_of
     group by x.document_reference)
  select coalesce(jsonb_agg(jsonb_build_object('account_code', d.account_code, 'number', d.number, 'balance', round(d.balance_amount, 4), 'paid', round(d.paid_amount, 4),
           'linked_total', round(p.linked, 4), 'unapplied', round(p.linked - d.paid_amount, 4), 'payments', p.payments) order by d.account_code, d.number), '[]'::jsonb)
    into v_gaps from d join p on p.number = d.number where p.linked - d.paid_amount > 0.005;
  return jsonb_build_object('side', p_side, 'as_of', p_as_of, 'documents', v_docs, 'reference_gaps', v_gaps);
end $$;

do $$
declare r text;
begin
  execute 'revoke all on function public.acc_report_allocation_inputs(text, date) from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.acc_report_allocation_inputs(text, date) from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then execute 'grant execute on function public.acc_report_allocation_inputs(text, date) to service_role'; end if;
end $$;

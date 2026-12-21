-- v44: (1) a correction to the bank reconciliation of v39, and (2) the party reconciliation report.
--
-- (1) acc_recon_candidate_lines (v39) listed every counted ledger line of the account up to the date. SmartLife closes
--     a fiscal year through the next year's opening entry, which RESTATES every balance (v32), so the earlier year's lines
--     and the opening entry together counted the carried balance twice. The function now applies the ledger's own rule,
--     the one acc_ledger_balance_of uses: from the latest opening on or before the date, the opening entry once, then the
--     lines after it; native lines that are not openings always count. Its book_balance equals acc_ledger_balance_of.
--     No reconciliation had been completed in production when this was written; no data is changed.
--
-- (2) acc_report_party_reconciliation(side, as_of): for payables (suppliers) or receivables (customers), per party
--     account: the ledger balance, the open documents (gross, credits, net) of the document register, and the
--     difference. It explains nothing by itself and adjusts nothing: a difference stays a difference, with the ledger
--     lines and the documents behind it one click away in the report.
-- Additive: two functions replaced or created. Read-only. Nothing is posted or changed.
-- Rollback: re-apply v39 for the first function; drop function if exists acc_report_party_reconciliation(text, date);

create or replace function acc_recon_candidate_lines(p_account text, p_to date, p_recon uuid default null) returns jsonb language plpgsql stable as $$
declare v_rows jsonb; v_book numeric; v_n bigint; v_reset date;
begin
  if p_account is null or btrim(p_account) = '' then raise exception 'ACC:ACCOUNT_REQUIRED'; end if;
  if p_to is null then raise exception 'ACC:INVALID_DATE'; end if;
  v_reset := acc_ledger_reset_date(p_to, null);
  select coalesce(sum(l.debit - l.credit), 0), count(*) into v_book, v_n
    from acc_ledger_eligible_lines(null) l
   where l.account_code = p_account and l.entry_date <= p_to
     and ((l.src = 'native' and not l.is_year_opening) or v_reset is null or l.entry_date >= v_reset)
     and (not l.is_year_opening or v_reset is null or l.entry_date = v_reset);
  select coalesce(jsonb_agg(x order by x.entry_date, x.entry_order, x.line_seq), '[]'::jsonb) into v_rows from (
    select l.src, l.entry_key, l.line_key, l.entry_date, l.entry_no, l.reference, coalesce(nullif(l.line_description, ''), l.entry_description) as description,
           l.debit, l.credit, l.entry_order, l.line_seq, l.is_year_opening, c.reconciliation_id as cleared_in
      from acc_ledger_eligible_lines(null) l
      left join acc_bank_reconciliation_lines c on c.src = l.src and c.entry_key = l.entry_key and c.line_key = l.line_key
     where l.account_code = p_account and l.entry_date <= p_to
       and ((l.src = 'native' and not l.is_year_opening) or v_reset is null or l.entry_date >= v_reset)
       and (not l.is_year_opening or v_reset is null or l.entry_date = v_reset)
       and (c.reconciliation_id is null or c.reconciliation_id = p_recon)
     order by l.entry_date, l.entry_order, l.line_seq
     limit 5000) x;
  return jsonb_build_object('account_code', p_account, 'date_to', p_to, 'book_balance', v_book, 'line_count', v_n, 'reset_date', v_reset,
                            'rows', v_rows, 'truncated', v_n > 5000 and jsonb_array_length(v_rows) >= 5000);
end $$;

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
    select s.raw_payload ->> 'account_num' as code,
           sum(r.balance_amount) filter (where r.balance_amount > 0) as gross,
           sum(r.balance_amount) filter (where r.balance_amount < 0) as credits,
           sum(r.balance_amount) as net, count(*) as n
      from acc_document_register r
      left join erp_financial_source_records s on r.source = 'smartlife' and s.external_id = r.external_id and s.record_type = v_rec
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
  foreach f in array array['acc_recon_candidate_lines(text, date, uuid)', 'acc_report_party_reconciliation(text, date)'] loop
    execute format('revoke all on function public.%s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function public.%s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function public.%s to service_role', f); end if;
  end loop;
end $$;

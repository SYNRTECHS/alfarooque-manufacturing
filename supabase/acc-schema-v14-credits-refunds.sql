-- Accounting v14: customer and supplier credits, refunds, and applying a credit to another document.
--
-- Additive. Run after v05–v13 (v12 as amended in the same change: a credit note may now exceed the unpaid balance,
-- up to what remains of the document).
--
-- Why. A return against a paid invoice leaves the customer in credit: the credit note lowers the amount owed below
-- what was already paid. v12 refused such a note, so a paid invoice could not be returned at all. Now:
--
--   credit of a document   = payments allocated to it − (total_amount + adjusted_total), when positive.
--                            For an invoice we owe the customer that much; for a bill the supplier owes us.
--   refund                 pays the credit out (invoice) or receives it back (bill) through cash or bank:
--                            invoice: Dr receivables, Cr cash/bank      bill: Dr cash/bank, Cr payables
--                          and takes it off the document's paid amount.
--   apply credit           moves credit to another posted document of the same party. No cash moves and the same
--                          control account is debited and credited, so there is no journal entry: the receivable
--                          (or payable) simply shifts from one document to the other.
--   reversal               acc_reverse_payment now undoes a receipt/payment, a refund or a credit application. A
--                          receipt cannot be reversed while credit taken from it has been refunded or applied; reverse
--                          the refund or the application first.
--
-- Every amount is stored once: on acc_payments, with one signed allocation per document. A document's paid amount is
-- still the sum of its allocations, so status, balances, the register and the reports need no other change.
-- Stock and VAT are not touched here; a return's stock movement and VAT belong to its credit note (v12).

begin;

alter table acc_payments add column if not exists purpose text not null default 'payment';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'acc_payments_purpose_check') then
    alter table acc_payments add constraint acc_payments_purpose_check check (purpose in ('payment', 'refund', 'credit_applied'));
  end if;
end $$;

-- Paid so far and credit available on one document (live, from the allocations).
create or replace function acc_document_paid(p_type text, p_id uuid) returns numeric language sql stable as $$
  select coalesce(sum(a.amount), 0) from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
   where (case when p_type = 'invoice' then a.invoice_id else a.bill_id end) = p_id and p.reversed_at is null;
$$;

create or replace function acc_document_credit(p_type text, p_id uuid) returns numeric language sql stable as $$
  select greatest(acc_document_paid(p_type, p_id)
           - coalesce(case when p_type = 'invoice' then (select total_amount + adjusted_total from acc_invoices where id = p_id)
                           else (select total_amount + adjusted_total from acc_bills where id = p_id) end, 0), 0);
$$;

create or replace function acc_record_refund(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_type text := p_payload->>'doc_type';
  v_doc uuid := nullif(p_payload->>'doc_id', '')::uuid;
  v_amount numeric := nullif(p_payload->>'amount', '')::numeric;
  v_date date := coalesce(nullif(p_payload->>'refund_date', '')::date, current_date);
  v_acct text := coalesce(nullif(p_payload->>'account_key', ''), 'bank');
  v_reason text := nullif(trim(p_payload->>'reason'), '');
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_pay acc_payments%rowtype; v_status text; v_party text; v_docno text; v_number text; v_entry uuid; v_credit numeric;
begin
  if v_type not in ('invoice', 'bill') or v_doc is null then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  if v_acct not in ('cash', 'bank') then raise exception 'ACC:INVALID_PAYMENT_ACCOUNT'; end if;
  if v_amount is null or v_amount <= 0 or scale(v_amount) > 2 then raise exception 'ACC:INVALID_AMOUNT'; end if;
  if v_reason is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  if v_key is null then raise exception 'ACC:IDEMPOTENCY_KEY_REQUIRED'; end if;

  if v_type = 'invoice' then
    select status, customer_name, invoice_number into v_status, v_party, v_docno from acc_invoices where id = v_doc for update;
  else
    select status, vendor_name, bill_number into v_status, v_party, v_docno from acc_bills where id = v_doc for update;
  end if;
  if v_status is null then raise exception 'ACC:NOT_FOUND'; end if;
  -- After the lock: a retry that waited behind the first request finds its refund here and gets it back.
  select * into v_pay from acc_payments where idempotency_key = v_key;
  if found then
    if v_pay.purpose <> 'refund' or coalesce(v_pay.invoice_id, v_pay.bill_id) <> v_doc then raise exception 'ACC:IDEMPOTENCY_KEY_REUSED'; end if;
    return jsonb_build_object('payment', to_jsonb(v_pay), 'replayed', true);
  end if;
  if v_status not in ('Posted', 'Partially Paid', 'Paid') then raise exception 'ACC:NOT_REFUNDABLE'; end if;
  v_credit := acc_document_credit(v_type, v_doc);
  if v_credit <= 0 then raise exception 'ACC:NO_CREDIT'; end if;
  if v_amount > v_credit then raise exception 'ACC:EXCEEDS_CREDIT'; end if;

  v_number := acc_next_document_number(case when v_type = 'invoice' then 'refund' else 'supplier_refund' end, extract(year from v_date)::integer,
                case when v_type = 'invoice' then 'RFND-' else 'SRFD-' end);
  -- Money leaves us for a customer refund and reaches us for a supplier refund.
  insert into acc_payments (payment_number, payment_type, purpose, payment_date, amount, currency, reference, party_name, notes,
                            invoice_id, bill_id, created_by, idempotency_key, account_key)
  values (v_number, case when v_type = 'invoice' then 'payment' else 'receipt' end, 'refund', v_date, v_amount, 'SAR',
          nullif(trim(p_payload->>'reference'), ''), v_party, v_reason,
          case when v_type = 'invoice' then v_doc end, case when v_type = 'bill' then v_doc end, p_actor, v_key, v_acct)
  returning * into v_pay;
  insert into acc_payment_allocations (payment_id, invoice_id, bill_id, amount)
  values (v_pay.id, case when v_type = 'invoice' then v_doc end, case when v_type = 'bill' then v_doc end, -v_amount);
  v_entry := acc_post_journal(v_date, 'Refund ' || v_number || ' for ' || v_docno, v_number, 'refund', v_pay.id,
    case when v_type = 'invoice' then jsonb_build_array(
        jsonb_build_object('key', 'receivables', 'debit', v_amount, 'credit', 0, 'description', v_docno),
        jsonb_build_object('key', v_acct, 'debit', 0, 'credit', v_amount, 'description', v_party))
      else jsonb_build_array(
        jsonb_build_object('key', v_acct, 'debit', v_amount, 'credit', 0, 'description', v_party),
        jsonb_build_object('key', 'payables', 'debit', 0, 'credit', v_amount, 'description', v_docno)) end, p_actor);
  update acc_payments set journal_entry_id = v_entry where id = v_pay.id returning * into v_pay;
  perform acc_refresh_document_status(v_type, v_doc);
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', v_pay.id, 'refund', p_actor, jsonb_build_object('doc_type', v_type, 'doc_id', v_doc, 'amount', v_amount, 'number', v_number, 'reason', v_reason));
  return jsonb_build_object('payment', to_jsonb(v_pay));
end $$;

create or replace function acc_apply_credit(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_type text := p_payload->>'doc_type';
  v_from uuid := nullif(p_payload->>'from_id', '')::uuid;
  v_to uuid := nullif(p_payload->>'to_id', '')::uuid;
  v_amount numeric := nullif(p_payload->>'amount', '')::numeric;
  v_date date := coalesce(nullif(p_payload->>'apply_date', '')::date, current_date);
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_pay acc_payments%rowtype; v_number text; v_credit numeric;
  v_from_status text; v_from_party text; v_from_no text; v_to_status text; v_to_party text; v_to_no text; v_to_owed numeric;
begin
  if v_type not in ('invoice', 'bill') or v_from is null or v_to is null or v_from = v_to then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  if v_amount is null or v_amount <= 0 or scale(v_amount) > 2 then raise exception 'ACC:INVALID_AMOUNT'; end if;
  if v_key is null then raise exception 'ACC:IDEMPOTENCY_KEY_REQUIRED'; end if;

  -- Both documents are locked in id order, so two applications crossing each other cannot deadlock.
  if v_type = 'invoice' then
    perform 1 from acc_invoices where id in (v_from, v_to) order by id for update;
    select status, customer_name, invoice_number into v_from_status, v_from_party, v_from_no from acc_invoices where id = v_from;
    select status, customer_name, invoice_number, total_amount + adjusted_total into v_to_status, v_to_party, v_to_no, v_to_owed from acc_invoices where id = v_to;
  else
    perform 1 from acc_bills where id in (v_from, v_to) order by id for update;
    select status, vendor_name, bill_number into v_from_status, v_from_party, v_from_no from acc_bills where id = v_from;
    select status, vendor_name, bill_number, total_amount + adjusted_total into v_to_status, v_to_party, v_to_no, v_to_owed from acc_bills where id = v_to;
  end if;
  if v_from_status is null or v_to_status is null then raise exception 'ACC:NOT_FOUND'; end if;
  select * into v_pay from acc_payments where idempotency_key = v_key;
  if found then
    if v_pay.purpose <> 'credit_applied' or coalesce(v_pay.invoice_id, v_pay.bill_id) <> v_to then raise exception 'ACC:IDEMPOTENCY_KEY_REUSED'; end if;
    return jsonb_build_object('payment', to_jsonb(v_pay), 'replayed', true);
  end if;
  if lower(trim(v_from_party)) is distinct from lower(trim(v_to_party)) then raise exception 'ACC:DIFFERENT_PARTY'; end if;
  if v_from_status not in ('Posted', 'Partially Paid', 'Paid') then raise exception 'ACC:NOT_REFUNDABLE'; end if;
  if v_to_status not in ('Posted', 'Partially Paid') then raise exception 'ACC:NOT_PAYABLE'; end if;
  v_credit := acc_document_credit(v_type, v_from);
  if v_credit <= 0 then raise exception 'ACC:NO_CREDIT'; end if;
  if v_amount > v_credit then raise exception 'ACC:EXCEEDS_CREDIT'; end if;
  if acc_document_paid(v_type, v_to) + v_amount > v_to_owed then raise exception 'ACC:OVERPAYMENT'; end if;

  v_number := acc_next_document_number('credit_application', extract(year from v_date)::integer, 'CRA-');
  insert into acc_payments (payment_number, payment_type, purpose, payment_date, amount, currency, reference, party_name, notes,
                            invoice_id, bill_id, created_by, idempotency_key)
  values (v_number, case when v_type = 'invoice' then 'receipt' else 'payment' end, 'credit_applied', v_date, v_amount, 'SAR',
          v_from_no, v_to_party, 'Credit of ' || v_from_no || ' applied to ' || v_to_no,
          case when v_type = 'invoice' then v_to end, case when v_type = 'bill' then v_to end, p_actor, v_key)
  returning * into v_pay;
  insert into acc_payment_allocations (payment_id, invoice_id, bill_id, amount) values
    (v_pay.id, case when v_type = 'invoice' then v_to end, case when v_type = 'bill' then v_to end, v_amount),
    (v_pay.id, case when v_type = 'invoice' then v_from end, case when v_type = 'bill' then v_from end, -v_amount);
  perform acc_refresh_document_status(v_type, v_from);
  perform acc_refresh_document_status(v_type, v_to);
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', v_pay.id, 'apply_credit', p_actor, jsonb_build_object('doc_type', v_type, 'from_id', v_from, 'to_id', v_to, 'amount', v_amount, 'number', v_number));
  return jsonb_build_object('payment', to_jsonb(v_pay));
end $$;

-- v05 body, extended to refunds and credit applications, and guarded: a document's paid amount never goes below zero.
create or replace function acc_reverse_payment(p_payment uuid, p_reason text, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_pay acc_payments%rowtype; v_type text; v_entry uuid; v_alloc record; v_refund boolean;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_pay from acc_payments where id = p_payment for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_pay.reversed_at is not null then return jsonb_build_object('payment', to_jsonb(v_pay), 'replayed', true); end if;
  if v_pay.purpose <> 'credit_applied' and v_pay.journal_entry_id is null then raise exception 'ACC:NOT_REVERSIBLE'; end if;
  v_type := case when v_pay.invoice_id is not null then 'invoice' else 'bill' end;
  v_refund := v_pay.purpose = 'refund';
  if v_type = 'invoice' then
    perform 1 from acc_invoices where id in (select invoice_id from acc_payment_allocations where payment_id = p_payment) order by id for update;
  else
    perform 1 from acc_bills where id in (select bill_id from acc_payment_allocations where payment_id = p_payment) order by id for update;
  end if;
  -- Taking this row away must not leave any document with less than nothing paid: that happens when credit that
  -- rests on this receipt has since been refunded or applied elsewhere.
  for v_alloc in select coalesce(invoice_id, bill_id) as doc, amount from acc_payment_allocations where payment_id = p_payment and amount > 0 loop
    if acc_document_paid(v_type, v_alloc.doc) - v_alloc.amount < 0 then raise exception 'ACC:CREDIT_ALREADY_USED'; end if;
  end loop;

  if v_pay.purpose <> 'credit_applied' then
    v_entry := acc_post_journal(current_date, 'Reversal of ' || v_pay.payment_number, v_pay.payment_number, 'payment_reversal', v_pay.id,
      case when (v_type = 'invoice') <> v_refund then jsonb_build_array(     -- undo money in: a customer receipt, or a supplier refund
          jsonb_build_object('key', v_pay.account_key, 'debit', 0, 'credit', v_pay.amount, 'description', v_pay.party_name),
          jsonb_build_object('key', case when v_type = 'invoice' then 'receivables' else 'payables' end, 'debit', v_pay.amount, 'credit', 0,
                             'description', case when v_refund then 'Refund reversed' else 'Receipt reversed' end))
        else jsonb_build_array(                                               -- undo money out: a supplier payment, or a customer refund
          jsonb_build_object('key', case when v_type = 'invoice' then 'receivables' else 'payables' end, 'debit', 0, 'credit', v_pay.amount,
                             'description', case when v_refund then 'Refund reversed' else 'Payment reversed' end),
          jsonb_build_object('key', v_pay.account_key, 'debit', v_pay.amount, 'credit', 0, 'description', v_pay.party_name)) end,
      p_actor, v_pay.journal_entry_id);
  end if;
  update acc_payments set reversed_at = now(), reversal_reason = trim(p_reason), reversal_entry_id = v_entry, updated_at = now()
    where id = p_payment returning * into v_pay;
  for v_alloc in select distinct coalesce(invoice_id, bill_id) as doc from acc_payment_allocations where payment_id = p_payment loop
    perform acc_refresh_document_status(v_type, v_alloc.doc);
  end loop;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', p_payment, 'reverse', p_actor, jsonb_build_object('reason', trim(p_reason), 'journal_entry_id', v_entry, 'purpose', v_pay.purpose));
  return jsonb_build_object('payment', to_jsonb(v_pay));
end $$;

-- Only the server (service role) may call these.
do $$
declare r text; f text;
begin
  foreach f in array array['acc_document_paid(text,uuid)', 'acc_document_credit(text,uuid)', 'acc_record_refund(jsonb,uuid)',
    'acc_apply_credit(jsonb,uuid)', 'acc_reverse_payment(uuid,text,uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

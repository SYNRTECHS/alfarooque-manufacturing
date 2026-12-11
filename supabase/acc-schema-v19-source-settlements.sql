-- Accounting v19: settling imported SmartLife documents here after the cutover.
--
-- Additive and re-runnable. Run after v05–v18. No imported row is written, updated or locked by this file or by its
-- functions: erp_financial_source_records stays the old ERP's own data and is only read.
--
-- Why. After the cutover date the company stops using SmartLife. Sales invoices of SmartLife that are still unpaid,
-- purchase invoices that are still owed and credit balances (returns, overpayments) must then be received, paid or paid
-- out here. Until now a payment could only be recorded against a document created in this app.
--
-- What it adds
--   acc_payment_allocations.source_record_type / source_external_id
--                         an allocation may now name an imported document instead of a native invoice or bill. The
--                         check acc_payment_allocations_target_check keeps every allocation on exactly one of the
--                         three targets. It REPLACES acc_pa_one_target (inv-schema-v02: "an invoice or a bill, exactly
--                         one"), the only existing object this file removes; for native rows the rule is the same.
--   acc_source_settled()                 live native settlements of one imported document (signed like every other
--                                        allocation: + lowers what is owed, − is a credit paid out / received back).
--   acc_source_settlement_state()        the single definition of what is open on an imported document, whether it
--                                        may be settled and, if not, why. Read-only.
--   acc_source_settlement_info()         the state plus the settlements recorded here (live and reversed). Read-only.
--   acc_record_source_settlement()       records one settlement: number, payment row, allocation, balanced journal
--                                        entry through acc_post_journal (so the closed-period check applies), audit.
--   acc_reverse_payment()                RE-CREATED from its CURRENT body in supabase/acc-schema-v14-credits-refunds.sql
--                                        (the newest migration that defines it). Changes, each marked "v19" below:
--                                          1. the side (invoice / bill) of a payment with no native document comes
--                                             from its allocation's source_record_type;
--                                          2. such a payment takes the same advisory lock as a new settlement of that
--                                             imported document instead of a native row lock;
--                                          3. the "paid must not go below zero" guard looks at native allocations only;
--                                          4. the status refresh skips allocations that have no native document.
--                                        A payment allocated to native documents runs exactly the v14 statements.
--   acc_document_register                RE-CREATED from its CURRENT definition in supabase/acc-schema-v12-adjustment-notes.sql
--                                        (the newest migration that defines it; v16 only reads it). Every existing
--                                        column keeps its name, position and type. Changes, imported rows only:
--                                          paid_amount    = SmartLife paid + native settlements;
--                                          balance_amount = SmartLife balance − native settlements;
--                                          status         follows that balance once something was settled here;
--                                        and three columns at the end: settlement_state, source_balance_amount,
--                                        settled_amount. An imported document nobody settled here reads exactly as before.
--   acc_party_statement_lines            RE-CREATED from its CURRENT definition in supabase/acc-schema-v16-statements-attachments.sql.
--                                        One added branch: a native settlement of an imported document is its own
--                                        dated 'payment' / 'refund' line. Without it the register's reduced balance
--                                        would surface as a 'difference' line. Nothing else is changed.
--   acc_source_settlement_summary        read-only view: one row per imported document that has live native
--                                        settlements (source figures, settled, open, over_settled). The dashboard and
--                                        the Reports hub take their reduced balances from it.
--
-- Rules (acc_source_settlement_state and acc_record_source_settlement are the single definition)
--   open amount   = SmartLife balance, rounded to two decimals − live native settlements of the document.
--   A settlement is refused unless: a cutover date is set; the settlement date is on/after it; the document exists and
--   is dated before it; SmartLife does not itself show the document settled (balance 0.00); something is open; and the
--   amount is not more than what is open.
--   Direction follows the sign of what is open:
--     sales invoice, open > 0     receipt             Dr cash/bank     Cr receivables     RCPT-
--     purchase invoice, open > 0  payment             Dr payables      Cr cash/bank       PAY-
--     sales invoice, open < 0     credit paid out     Dr receivables   Cr cash/bank       RFND-
--     purchase invoice, open < 0  credit received     Dr cash/bank     Cr payables        SRFD-
--   The opening-balance journal posted at the cutover (v18) already carries these balances on receivables and
--   payables, so a settlement posts exactly like a native payment. It is not revenue: sales, purchases and VAT do not
--   change.
--   Concurrency: an imported document has no native row to lock, so every settlement (and reversal) of one document
--   takes pg_advisory_xact_lock on its type and id; the open amount is read after the lock.
--   Idempotency: the key is required. It is checked before the lock and again after it, so a double click returns the
--   first settlement. The same key on another document is refused.
--   SmartLife may still rewrite a document. When its balance changes so that the settlements recorded here are more
--   than it (in the balance's own direction), the document is OVER-SETTLED: the register shows the signed remainder
--   and settlement_state 'over_settled', never a silent figure, and no further settlement is taken until a settlement
--   recorded here is reversed or the source is corrected.
--
-- Rollback (safe while no imported document has been settled here; otherwise reverse those settlements first):
--   re-run acc_reverse_payment from v14, the register view from v12 and the statement view from v16 (create or replace
--   view cannot remove the three added columns: drop view acc_party_statement_lines and acc_document_register first);
--   drop view if exists acc_source_settlement_summary;
--   drop function if exists acc_record_source_settlement(jsonb, uuid), acc_source_settlement_info(text, text),
--     acc_source_settlement_state(text, text), acc_source_settled(text, text);
--   alter table acc_payment_allocations drop constraint if exists acc_payment_allocations_target_check;
--   alter table acc_payment_allocations add constraint acc_pa_one_target check
--     ((invoice_id is not null and bill_id is null) or (invoice_id is null and bill_id is not null));
--   The two added columns are nullable and can stay.
-- After v19, re-running v12 or v16 alone is refused by Postgres or leaves an older view (their views have fewer
-- columns / an older body); re-run v19 after them, as the last file.

begin;

-- ------------------------------------------------------------------ structure
alter table acc_payment_allocations
  add column if not exists source_record_type text,
  add column if not exists source_external_id text;

comment on column acc_payment_allocations.source_record_type is 'Imported document this allocation settles: sales_invoice or purchase_invoice (erp_financial_source_records.record_type). Null for a native document.';
comment on column acc_payment_allocations.source_external_id is 'erp_financial_source_records.external_id of the imported document this allocation settles. Null for a native document.';

-- Every allocation names exactly one target. Added NOT VALID so it binds every new row at once without depending on
-- rows written before v05; it is then validated when the existing rows already conform.
-- Where the table was created by inv-schema-v02-cross-app.sql it carries acc_pa_one_target ("an invoice or a bill,
-- exactly one"), which would refuse an allocation to an imported document. The new check says the same for native
-- rows and admits the third target, so it replaces the old one: the old one is dropped only after the new one exists.
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'acc_payment_allocations_target_check') then
    alter table acc_payment_allocations add constraint acc_payment_allocations_target_check check (
      num_nonnulls(invoice_id, bill_id, source_external_id) = 1
      and (source_external_id is null) = (source_record_type is null)
      and (source_record_type is null or source_record_type in ('sales_invoice', 'purchase_invoice'))
      and (source_external_id is null or btrim(source_external_id) <> '')) not valid;
  end if;
  begin
    alter table acc_payment_allocations validate constraint acc_payment_allocations_target_check;
  exception when check_violation then
    raise notice 'acc_payment_allocations_target_check stays NOT VALID: older allocation rows name no document or two. New rows are checked.';
  end;
  alter table acc_payment_allocations drop constraint if exists acc_pa_one_target;
end $$;

create index if not exists acc_payment_allocations_source_idx
  on acc_payment_allocations (source_record_type, source_external_id) where source_external_id is not null;

-- ------------------------------------------------------------------ what is open on an imported document
-- Live native settlements of one imported document, signed like every allocation.
create or replace function acc_source_settled(p_record_type text, p_external_id text) returns numeric language sql stable as $$
  select coalesce(sum(a.amount), 0) from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
   where a.source_record_type = p_record_type and a.source_external_id = p_external_id and p.reversed_at is null;
$$;

-- p_doc_type: 'invoice' (SmartLife sales invoice) or 'bill' (SmartLife purchase invoice). Read-only.
-- reason is null when a settlement may be recorded, otherwise the code acc_record_source_settlement raises.
create or replace function acc_source_settlement_state(p_doc_type text, p_external_id text) returns jsonb
language plpgsql stable as $$
declare
  v_ext text := nullif(btrim(p_external_id), '');
  v_rtype text; v_cutover date; v_doc record; v_party text;
  v_balance numeric; v_settled numeric; v_open numeric; v_over boolean; v_reason text; v_live integer;
begin
  if p_doc_type is null or p_doc_type not in ('invoice', 'bill') or v_ext is null then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  v_rtype := case p_doc_type when 'invoice' then 'sales_invoice' else 'purchase_invoice' end;
  select cutover_date into v_cutover from acc_settings order by id limit 1;
  select r.source_reference, r.party_name, r.record_date, r.currency, r.total_amount, r.paid_amount, r.balance_amount
    into v_doc
    from erp_financial_source_records r
   where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife' and r.record_type = v_rtype and r.external_id = v_ext;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  -- The party as the register shows it: a local correction of the name, when one is active.
  select max(local_value) into v_party from acc_source_corrections
   where tenant_id = 'alfarooque' and status = 'active' and record_type = v_rtype and external_id = v_ext and field = 'party_name';
  v_party := coalesce(nullif(btrim(v_party), ''), v_doc.party_name);

  v_balance := round(coalesce(v_doc.balance_amount, 0), 2);
  select coalesce(sum(a.amount), 0), count(*) into v_settled, v_live
    from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
   where a.source_record_type = v_rtype and a.source_external_id = v_ext and p.reversed_at is null;
  v_open := v_balance - v_settled;
  -- More was settled here, in the balance's own direction, than SmartLife now shows as the balance.
  v_over := v_settled <> 0 and ((v_balance >= 0 and v_settled > v_balance) or (v_balance <= 0 and v_settled < v_balance));
  v_reason := case
    when v_cutover is null then 'NO_CUTOVER_DATE'
    when v_doc.record_date is null or v_doc.record_date >= v_cutover then 'SOURCE_NOT_BEFORE_CUTOVER'
    when v_over then 'OVER_SETTLED'
    when v_balance = 0 then 'SOURCE_ALREADY_SETTLED'
    when v_open = 0 then 'NOTHING_OPEN' end;
  return jsonb_build_object(
    'doc_type', p_doc_type, 'record_type', v_rtype, 'external_id', v_ext,
    'reference', v_doc.source_reference, 'party', v_party, 'record_date', v_doc.record_date, 'currency', coalesce(v_doc.currency, 'SAR'),
    'total_amount', round(coalesce(v_doc.total_amount, 0), 2),
    'source_paid_amount', round(coalesce(v_doc.paid_amount, 0), 2),
    'source_balance_amount', v_balance,
    'settled_amount', round(v_settled, 2), 'live_settlements', v_live,
    'open_amount', round(v_open, 2), 'max_amount', round(abs(v_open), 2),
    'direction', case when v_open = 0 then null
                      when p_doc_type = 'invoice' and v_open > 0 then 'receipt'
                      when p_doc_type = 'bill' and v_open > 0 then 'payment'
                      when p_doc_type = 'invoice' then 'credit_payout' else 'credit_receipt' end,
    'over_settled', v_over, 'cutover_date', v_cutover,
    'can_settle', v_reason is null, 'reason', v_reason);
end $$;

-- The state plus every settlement recorded here for the document, oldest first, reversed ones included.
create or replace function acc_source_settlement_info(p_doc_type text, p_external_id text) returns jsonb
language sql stable as $$
  select acc_source_settlement_state(p_doc_type, p_external_id) || jsonb_build_object('settlements', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', p.id, 'payment_number', p.payment_number, 'payment_type', p.payment_type, 'purpose', p.purpose,
             'payment_date', p.payment_date, 'amount', round(p.amount, 2), 'allocated', round(a.amount, 2), 'account_key', p.account_key,
             'reference', p.reference, 'notes', p.notes, 'journal_entry_id', p.journal_entry_id,
             'reversed_at', p.reversed_at, 'reversal_reason', p.reversal_reason, 'reversal_entry_id', p.reversal_entry_id,
             'created_at', p.created_at) order by p.created_at, p.payment_number)
      from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
     where a.source_record_type = case p_doc_type when 'invoice' then 'sales_invoice' else 'purchase_invoice' end
       and a.source_external_id = nullif(btrim(p_external_id), '')), '[]'::jsonb));
$$;

-- ------------------------------------------------------------------ record a settlement
-- p_payload: { doc_type: 'invoice'|'bill', external_id, amount, date?, account_key?: 'cash'|'bank', reference?, note?,
--              idempotency_key }
create or replace function acc_record_source_settlement(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_type text := p_payload->>'doc_type';
  v_ext text := nullif(btrim(p_payload->>'external_id'), '');
  v_amount numeric := nullif(p_payload->>'amount', '')::numeric;
  v_date date := coalesce(nullif(p_payload->>'date', '')::date, current_date);
  v_acct text := coalesce(nullif(p_payload->>'account_key', ''), 'bank');
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_rtype text; v_state jsonb; v_open numeric; v_credit boolean; v_party text; v_docno text;
  v_pay acc_payments%rowtype; v_number text; v_entry uuid;
begin
  if v_type is null or v_type not in ('invoice', 'bill') or v_ext is null then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  if v_acct not in ('cash', 'bank') then raise exception 'ACC:INVALID_PAYMENT_ACCOUNT'; end if;
  if v_amount is null or v_amount <= 0 or scale(v_amount) > 2 then raise exception 'ACC:INVALID_AMOUNT'; end if;
  if v_key is null then raise exception 'ACC:IDEMPOTENCY_KEY_REQUIRED'; end if;
  v_rtype := case v_type when 'invoice' then 'sales_invoice' else 'purchase_invoice' end;

  -- A retry of a finished request gets its settlement back without waiting.
  select * into v_pay from acc_payments where idempotency_key = v_key;
  if found then
    if not exists (select 1 from acc_payment_allocations a where a.payment_id = v_pay.id and a.source_record_type = v_rtype and a.source_external_id = v_ext) then
      raise exception 'ACC:IDEMPOTENCY_KEY_REUSED';
    end if;
    return jsonb_build_object('payment', to_jsonb(v_pay), 'settlement', acc_source_settlement_state(v_type, v_ext), 'replayed', true);
  end if;

  -- The imported document has no native row to lock: one advisory lock per document serializes its settlements.
  perform pg_advisory_xact_lock(hashtextextended('acc_source_settlement:' || v_rtype || ':' || v_ext, 0));
  -- After the lock: a concurrent retry with the same key waited here while the first request committed.
  select * into v_pay from acc_payments where idempotency_key = v_key;
  if found then
    if not exists (select 1 from acc_payment_allocations a where a.payment_id = v_pay.id and a.source_record_type = v_rtype and a.source_external_id = v_ext) then
      raise exception 'ACC:IDEMPOTENCY_KEY_REUSED';
    end if;
    return jsonb_build_object('payment', to_jsonb(v_pay), 'settlement', acc_source_settlement_state(v_type, v_ext), 'replayed', true);
  end if;

  -- The cutover date cannot move while this settlement is being posted (acc_set_cutover_date locks the same row).
  perform 1 from acc_settings order by id limit 1 for share;
  v_state := acc_source_settlement_state(v_type, v_ext);
  if not (v_state->>'can_settle')::boolean then raise exception 'ACC:%', v_state->>'reason'; end if;
  if v_date < (v_state->>'cutover_date')::date then raise exception 'ACC:SETTLEMENT_BEFORE_CUTOVER'; end if;
  v_open := (v_state->>'open_amount')::numeric;
  if v_amount > abs(v_open) then raise exception 'ACC:EXCEEDS_OPEN'; end if;
  v_credit := v_open < 0;
  v_party := v_state->>'party';
  v_docno := coalesce(nullif(btrim(v_state->>'reference'), ''), v_ext);

  -- Numbered like native receipts, payments and refunds (same sequences as v05 / v14).
  v_number := acc_next_document_number(
    case when v_credit then case when v_type = 'invoice' then 'refund' else 'supplier_refund' end
         else case when v_type = 'invoice' then 'receipt' else 'payment' end end,
    extract(year from v_date)::integer,
    case when v_credit then case when v_type = 'invoice' then 'RFND-' else 'SRFD-' end
         else case when v_type = 'invoice' then 'RCPT-' else 'PAY-' end end);
  -- Money reaches us for a customer receipt and for a supplier credit received back; it leaves us otherwise.
  insert into acc_payments (payment_number, payment_type, purpose, payment_date, amount, currency, reference, party_name, notes,
                            created_by, idempotency_key, account_key)
  values (v_number, case when (v_type = 'invoice') <> v_credit then 'receipt' else 'payment' end,
          case when v_credit then 'refund' else 'payment' end, v_date, v_amount, coalesce(nullif(v_state->>'currency', ''), 'SAR'),
          nullif(trim(p_payload->>'reference'), ''), v_party, nullif(trim(p_payload->>'note'), ''), p_actor, v_key, v_acct)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning * into v_pay;
  if not found then
    -- The key was taken meanwhile by a request for another document (this document's requests wait on the lock).
    raise exception 'ACC:IDEMPOTENCY_KEY_REUSED';
  end if;
  insert into acc_payment_allocations (payment_id, source_record_type, source_external_id, amount)
  values (v_pay.id, v_rtype, v_ext, case when v_credit then -v_amount else v_amount end);

  v_entry := acc_post_journal(v_date,
    (case when v_credit then case when v_type = 'invoice' then 'Customer credit paid out ' else 'Supplier credit received ' end
          else case when v_type = 'invoice' then 'Receipt ' else 'Payment ' end end) || v_number || ' for SmartLife ' || v_docno,
    v_number, case when v_credit then 'refund' else 'payment' end, v_pay.id,
    case when (v_type = 'invoice') <> v_credit then
        -- money in: Dr cash/bank, Cr the control account
        jsonb_build_array(
          jsonb_build_object('key', v_acct, 'debit', v_amount, 'credit', 0, 'description', v_party),
          jsonb_build_object('key', case when v_type = 'invoice' then 'receivables' else 'payables' end, 'debit', 0, 'credit', v_amount, 'description', v_docno))
      else
        -- money out: Dr the control account, Cr cash/bank
        jsonb_build_array(
          jsonb_build_object('key', case when v_type = 'invoice' then 'receivables' else 'payables' end, 'debit', v_amount, 'credit', 0, 'description', v_docno),
          jsonb_build_object('key', v_acct, 'debit', 0, 'credit', v_amount, 'description', v_party)) end,
    p_actor);
  update acc_payments set journal_entry_id = v_entry where id = v_pay.id returning * into v_pay;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', v_pay.id, 'source_settlement', p_actor, jsonb_build_object(
    'doc_type', v_type, 'record_type', v_rtype, 'external_id', v_ext, 'reference', v_state->>'reference', 'number', v_number,
    'amount', v_amount, 'direction', v_state->>'direction', 'open_before', v_open, 'source_balance', (v_state->>'source_balance_amount')::numeric,
    'journal_entry_id', v_entry));
  return jsonb_build_object('payment', to_jsonb(v_pay), 'settlement', acc_source_settlement_state(v_type, v_ext));
end $$;

-- ------------------------------------------------------------------ reversal
-- Copied from supabase/acc-schema-v14-credits-refunds.sql (the current body). Every change is marked "v19"; a payment
-- allocated to native documents runs the same statements as in v14.
create or replace function acc_reverse_payment(p_payment uuid, p_reason text, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_pay acc_payments%rowtype; v_type text; v_entry uuid; v_alloc record; v_refund boolean;
  v_source record;                                                            -- v19: the imported document, if any
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_pay from acc_payments where id = p_payment for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_pay.reversed_at is not null then return jsonb_build_object('payment', to_jsonb(v_pay), 'replayed', true); end if;
  if v_pay.purpose <> 'credit_applied' and v_pay.journal_entry_id is null then raise exception 'ACC:NOT_REVERSIBLE'; end if;
  -- v19: a settlement of an imported document has no invoice_id / bill_id; its side is on its allocation.
  select a.source_record_type, a.source_external_id into v_source from acc_payment_allocations a
   where a.payment_id = p_payment and a.source_external_id is not null limit 1;
  v_type := case when v_pay.invoice_id is not null or (v_pay.bill_id is null and v_source.source_record_type = 'sales_invoice') then 'invoice' else 'bill' end;
  v_refund := v_pay.purpose = 'refund';
  if v_source.source_external_id is not null and v_pay.invoice_id is null and v_pay.bill_id is null then
    -- v19: the same lock a new settlement of this imported document takes.
    perform pg_advisory_xact_lock(hashtextextended('acc_source_settlement:' || v_source.source_record_type || ':' || v_source.source_external_id, 0));
  elsif v_type = 'invoice' then
    perform 1 from acc_invoices where id in (select invoice_id from acc_payment_allocations where payment_id = p_payment) order by id for update;
  else
    perform 1 from acc_bills where id in (select bill_id from acc_payment_allocations where payment_id = p_payment) order by id for update;
  end if;
  -- Taking this row away must not leave any document with less than nothing paid: that happens when credit that
  -- rests on this receipt has since been refunded or applied elsewhere.
  -- v19: native allocations only. An imported document has no paid amount of its own here; its open amount simply
  -- returns, and the register flags it if SmartLife's balance no longer covers what stays settled.
  for v_alloc in select coalesce(invoice_id, bill_id) as doc, amount from acc_payment_allocations
                  where payment_id = p_payment and amount > 0 and coalesce(invoice_id, bill_id) is not null loop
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
  -- v19: only native documents carry a stored paid amount and status to refresh.
  for v_alloc in select distinct coalesce(invoice_id, bill_id) as doc from acc_payment_allocations
                  where payment_id = p_payment and coalesce(invoice_id, bill_id) is not null loop
    perform acc_refresh_document_status(v_type, v_alloc.doc);
  end loop;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', p_payment, 'reverse', p_actor, jsonb_build_object('reason', trim(p_reason), 'journal_entry_id', v_entry, 'purpose', v_pay.purpose)
          -- v19: which imported document the reversed settlement belonged to.
          || case when v_source.source_external_id is not null
                  then jsonb_build_object('record_type', v_source.source_record_type, 'external_id', v_source.source_external_id) else '{}'::jsonb end);
  return jsonb_build_object('payment', to_jsonb(v_pay));
end $$;

-- ------------------------------------------------------------------ register (v12 view, imported rows net of native settlements)
-- Copied from supabase/acc-schema-v12-adjustment-notes.sql. Changes: the CTE `st`, the imported branch's paid amount,
-- balance and status, the join to `st`, and three columns at the end (null on native rows):
--   settlement_state       'none'          nothing was settled here;
--                          'partial'       part was settled here, the rest is still open;
--                          'settled'       open in SmartLife, settled here in full;
--                          'over_settled'  SmartLife's balance changed and is now less than what was settled here: review;
--   source_balance_amount  the balance as SmartLife has it;
--   settled_amount         live native settlements, signed (+ lowers the balance).
create or replace view public.acc_document_register
with (security_invoker = true) as
with s as (select (select cutover_date from public.acc_settings order by id limit 1) as cutover_date),
c as (
  select record_type, external_id,
         max(local_value) filter (where field = 'party_name') as party_local,
         max(source_value) filter (where field = 'party_name') as party_source_then,
         max(local_value) filter (where field = 'due_date') as due_local,
         max(source_value) filter (where field = 'due_date') as due_source_then,
         max(local_value) filter (where field = 'note') as note_local
  from public.acc_source_corrections
  where tenant_id = 'alfarooque' and status = 'active'
  group by record_type, external_id
),
nn as (
  select coalesce(invoice_id, bill_id) as doc_id, string_agg(note_number, ' ') as numbers
  from public.acc_adjustment_notes group by coalesce(invoice_id, bill_id)
),
st as (
  select a.source_record_type as record_type, a.source_external_id as external_id, sum(a.amount) as settled
  from public.acc_payment_allocations a
  join public.acc_payments p on p.id = a.payment_id and p.reversed_at is null
  where a.source_external_id is not null
  group by a.source_record_type, a.source_external_id
)
select
  'sale'::text as doc_type, 'native'::text as source, 'native:' || i.id::text as doc_key, i.id as native_id,
  null::text as external_id, i.invoice_number as number, i.customer_name as party, i.invoice_date as doc_date,
  i.due_date, i.currency, i.subtotal + i.adjusted_subtotal as subtotal, i.tax_amount + i.adjusted_tax as vat_amount,
  i.total_amount + i.adjusted_total as total_amount,
  coalesce(i.paid_amount, 0) as paid_amount,
  case when i.status in ('Draft', 'Reversed') then 0 else i.total_amount + i.adjusted_total - coalesce(i.paid_amount, 0) end as balance_amount,
  i.status, null::text as source_status, i.version, i.posted_at, i.reversed_at, i.credit_note_number as reversal_number,
  case when i.status in ('Draft', 'Reversed') or i.posted_at is null then false when s.cutover_date is null then false
       else i.invoice_date >= s.cutover_date end as in_totals,
  case when i.status = 'Draft' or i.posted_at is null then 'draft' when s.cutover_date is null then 'native_no_cutover'
       when i.invoice_date < s.cutover_date then 'native_before_cutover' when i.status = 'Reversed' then 'reversed'
       else 'counted' end as totals_reason,
  i.created_at,
  lower(concat_ws(' ', i.invoice_number, i.customer_name, i.credit_note_number, nn.numbers)) as search_text,
  false as corrected, false as correction_conflict, null::text as source_party, null::text as local_note,
  nn.doc_id is not null as adjusted,
  null::text as settlement_state, null::numeric as source_balance_amount, null::numeric as settled_amount
from public.acc_invoices i cross join s left join nn on nn.doc_id = i.id
union all
select
  'purchase', 'native', 'native:' || b.id::text, b.id, null, b.bill_number, b.vendor_name, b.bill_date, b.due_date,
  b.currency, b.subtotal + b.adjusted_subtotal, b.tax_amount + b.adjusted_tax, b.total_amount + b.adjusted_total, coalesce(b.paid_amount, 0),
  case when b.status in ('Draft', 'Reversed') then 0 else b.total_amount + b.adjusted_total - coalesce(b.paid_amount, 0) end,
  b.status, null, b.version, b.posted_at, b.reversed_at, null,
  case when b.status in ('Draft', 'Reversed') or b.posted_at is null then false when s.cutover_date is null then false
       else b.bill_date >= s.cutover_date end,
  case when b.status = 'Draft' or b.posted_at is null then 'draft' when s.cutover_date is null then 'native_no_cutover'
       when b.bill_date < s.cutover_date then 'native_before_cutover' when b.status = 'Reversed' then 'reversed'
       else 'counted' end,
  b.created_at, lower(concat_ws(' ', b.bill_number, b.vendor_name, nn.numbers)),
  false, false, null, null,
  nn.doc_id is not null,
  null, null, null
from public.acc_bills b cross join s left join nn on nn.doc_id = b.id
union all
select
  case r.record_type when 'sales_invoice' then 'sale' else 'purchase' end,
  'smartlife', 'smartlife:' || r.external_id, null, r.external_id, r.source_reference,
  coalesce(c.party_local, r.party_name), r.record_date, coalesce(c.due_local::date, r.due_date),
  r.currency, r.subtotal, r.vat_amount, r.total_amount,
  -- Untouched by native settlements: exactly SmartLife's figures, as before.
  case when st.external_id is null then r.paid_amount else round(r.paid_amount, 2) + st.settled end,
  case when st.external_id is null then r.balance_amount else round(r.balance_amount, 2) - st.settled end,
  case when st.external_id is not null then
         -- Something was settled here: the status follows what is still open.
         case when round(r.balance_amount, 2) - st.settled = 0 then 'Paid'
              when sign(round(r.balance_amount, 2) - st.settled) = sign(round(r.balance_amount, 2)) then 'Partially Paid'
              else 'Paid' end                                   -- over-settled: see settlement_state
       else case lower(coalesce(r.source_status, ''))
         when 'paid' then 'Paid' when 'partial' then 'Partially Paid' when 'due' then 'Unpaid' when 'pending' then 'Unpaid'
         else case when r.total_amount > 0 and r.balance_amount <= 0 then 'Paid'
                   when r.paid_amount > 0 then 'Partially Paid' else 'Unpaid' end end end,
  r.source_status, null, null, null, null,
  s.cutover_date is null or r.record_date is null or r.record_date < s.cutover_date,
  case when s.cutover_date is null or r.record_date is null or r.record_date < s.cutover_date then 'counted'
       else 'imported_after_cutover' end,
  r.created_at,
  lower(concat_ws(' ', r.source_reference, r.party_name, c.party_local, r.external_id)),
  c.external_id is not null,
  coalesce(c.party_local is not null and c.party_source_then is distinct from r.party_name, false)
    or coalesce(c.due_local is not null and c.due_source_then is distinct from r.due_date::text, false),
  case when c.party_local is not null then r.party_name end,
  c.note_local,
  false,
  case when st.external_id is null or st.settled = 0 then 'none'
       when (round(r.balance_amount, 2) >= 0 and st.settled > round(r.balance_amount, 2))
         or (round(r.balance_amount, 2) <= 0 and st.settled < round(r.balance_amount, 2)) then 'over_settled'
       when round(r.balance_amount, 2) - st.settled = 0 then 'settled'
       else 'partial' end,
  r.balance_amount,
  coalesce(st.settled, 0)
from public.erp_financial_source_records r cross join s
left join c on c.record_type = r.record_type and c.external_id = r.external_id
left join st on st.record_type = r.record_type and st.external_id = r.external_id
where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife'
  and r.record_type in ('sales_invoice', 'purchase_invoice');

comment on view public.acc_document_register is
  'Unified sales/purchase register (v19): native documents net of credit/debit notes + imported SmartLife history with local corrections, net of the settlements recorded here. Read-only.';

-- ------------------------------------------------------------------ statement lines (v16 view + native settlements of imported documents)
-- Copied from supabase/acc-schema-v16-statements-attachments.sql. The ONLY change is the branch marked "v19" in `l`.
create or replace view public.acc_party_statement_lines
with (security_invoker = true) as
with d as (
  -- The documents of the totals, as the register decides them, plus reversed native documents (original + reversal).
  select case g.doc_type when 'sale' then 'customer' else 'supplier' end as side,
         case g.doc_type when 'sale' then 'invoice' else 'bill' end as doc_kind,
         lower(btrim(coalesce(g.party, ''))) as party_key, btrim(g.party) as party,
         g.source, g.doc_key, g.native_id, g.external_id, g.number, g.doc_date,
         g.total_amount, g.balance_amount, g.totals_reason, g.reversed_at, g.reversal_number, g.source_status
    from public.acc_document_register g
   where g.in_totals or g.totals_reason = 'reversed'
),
base as (
  select d.*,
         -- A native document keeps its original total; its notes are separate lines. The register shows it net of notes.
         case when d.source = 'native' then coalesce(i.total_amount, b.total_amount, 0) else coalesce(d.total_amount, 0) end as doc_amount,
         d.source = 'smartlife' and (coalesce(d.total_amount, 0) < 0
           or concat_ws(' ', d.source_status, s.raw_payload->>'sale_status', s.raw_payload->>'status') like '%مرتجع%') as is_return
    from d
    left join public.acc_invoices i on d.source = 'native' and d.doc_kind = 'invoice' and i.id = d.native_id
    left join public.acc_bills b on d.source = 'native' and d.doc_kind = 'bill' and b.id = d.native_id
    left join public.erp_financial_source_records s on d.source = 'smartlife' and s.tenant_id = 'alfarooque' and s.source_system = 'smartlife'
         and s.record_type = case d.doc_kind when 'invoice' then 'sales_invoice' else 'purchase_invoice' end and s.external_id = d.external_id
),
h as (
  -- Imported payment rows with the running four-decimal sum of their document.
  select p.*, sum(p.amount) over (partition by p.doc_type, p.document_external_id order by p.paid_at, p.row_source, p.external_id
                                  rows between unbounded preceding and current row) as cum
    from public.acc_source_payment_history p
   where p.document_external_id is not null
),
l as (
  -- `amount` is signed towards the balance: positive raises what the customer owes us (or what we owe the supplier).
  select b.side, b.party_key, b.party, b.doc_date as line_date, 10 as sort_group,
         case when b.is_return then 'return' else b.doc_kind end as kind,
         b.source, b.doc_key, b.number as doc_number, b.number as reference, null::text as description,
         b.doc_amount as amount, null::numeric as source_amount, null::text as method, b.doc_key as line_id
    from base b
  union all
  select b.side, b.party_key, b.party, (b.reversed_at at time zone 'UTC')::date, 20, 'reversal',
         b.source, b.doc_key, b.number, coalesce(b.reversal_number, b.number), null,
         -b.doc_amount, null, null, b.doc_key || ':reversal'
    from base b
   where b.totals_reason = 'reversed'
  union all
  select b.side, b.party_key, b.party, n.note_date, 30, n.note_type || '_note',
         b.source, b.doc_key, b.number, n.note_number, n.reason,
         case n.note_type when 'credit' then -n.total_amount else n.total_amount end, null, null, 'note:' || n.id::text
    from public.acc_adjustment_notes n
    join base b on b.source = 'native' and b.totals_reason = 'counted' and b.native_id = coalesce(n.invoice_id, n.bill_id)
  union all
  select b.side, b.party_key, b.party, p.payment_date, 40,
         case p.purpose when 'refund' then 'refund' when 'credit_applied' then 'credit_applied' else 'payment' end,
         b.source, b.doc_key, b.number, p.payment_number, nullif(concat_ws(' · ', nullif(btrim(p.reference), ''), nullif(btrim(p.notes), '')), ''),
         -a.amount, null, p.account_key, 'alloc:' || a.id::text
    from public.acc_payment_allocations a
    join public.acc_payments p on p.id = a.payment_id and p.reversed_at is null
    join base b on b.source = 'native' and b.totals_reason = 'counted' and b.native_id = coalesce(a.invoice_id, a.bill_id)
  union all
  -- v19: a settlement recorded here against an imported document is its own dated line (receipt / payment, or a
  -- credit paid out / received back). Reversed settlements are left out, like reversed native payments.
  select b.side, b.party_key, b.party, p.payment_date, 40,
         case p.purpose when 'refund' then 'refund' else 'payment' end,
         b.source, b.doc_key, b.number, p.payment_number, nullif(concat_ws(' · ', nullif(btrim(p.reference), ''), nullif(btrim(p.notes), '')), ''),
         -a.amount, null, p.account_key, 'alloc:' || a.id::text
    from public.acc_payment_allocations a
    join public.acc_payments p on p.id = a.payment_id and p.reversed_at is null
    join base b on b.source = 'smartlife' and a.source_external_id = b.external_id
         and a.source_record_type = case b.doc_kind when 'invoice' then 'sales_invoice' else 'purchase_invoice' end
  union all
  select b.side, b.party_key, b.party, h.paid_at::date, 40,
         case when h.payment_kind = 'returned' or h.amount < 0 then 'refund' else 'payment' end,
         b.source, b.doc_key, b.number, coalesce(nullif(btrim(h.voucher_number), ''), nullif(btrim(h.payment_reference), '')), nullif(btrim(h.note), ''),
         -(round(h.cum, 2) - round(h.cum - h.amount, 2)), h.amount, coalesce(nullif(btrim(h.payment_method), ''), nullif(btrim(h.cash_account_name), '')),
         'pay:' || h.row_source || ':' || h.external_id
    from h
    join base b on b.source = 'smartlife' and b.doc_kind = h.doc_type and b.external_id = h.document_external_id
),
t as (select side, doc_key, sum(amount) as s from l group by side, doc_key)
select l.side, l.party_key, l.party, l.line_date, l.sort_group, l.kind, l.source, l.doc_key, l.doc_number, l.reference,
       l.description, round(l.amount, 2) as amount, l.source_amount, l.method, l.line_id
  from l
union all
-- What the document's own balance says beyond its lines (see the header). Never fires for a consistent document.
select b.side, b.party_key, b.party, b.doc_date, 90, 'difference', b.source, b.doc_key, b.number, b.number, null,
       round(coalesce(b.balance_amount, 0) - coalesce(t.s, 0), 2), null, null, b.doc_key || ':difference'
  from base b
  left join t on t.side = b.side and t.doc_key = b.doc_key
 where round(coalesce(b.balance_amount, 0) - coalesce(t.s, 0), 2) <> 0;

comment on view public.acc_party_statement_lines is
  'Statement lines by documents and their payments (v16, v19: with the settlements of imported documents recorded here), for the documents the register counts in totals. Read-only.';

-- ------------------------------------------------------------------ settled imported documents, one row each
-- For the dashboard and the Reports hub (they read the imported rows themselves and take the reduction from here) and
-- for reviewing over-settled documents. Same arithmetic as the register.
create or replace view public.acc_source_settlement_summary
with (security_invoker = true) as
select r.record_type, r.external_id, r.source_reference, r.party_name, r.record_date,
       r.total_amount, r.paid_amount as source_paid_amount, r.balance_amount as source_balance_amount,
       st.settled as settled_amount, st.settlements,
       round(r.paid_amount, 2) + st.settled as paid_amount,
       round(r.balance_amount, 2) - st.settled as open_amount,
       st.settled <> 0 and ((round(r.balance_amount, 2) >= 0 and st.settled > round(r.balance_amount, 2))
                         or (round(r.balance_amount, 2) <= 0 and st.settled < round(r.balance_amount, 2))) as over_settled
  from (
    select a.source_record_type as record_type, a.source_external_id as external_id, sum(a.amount) as settled, count(*) as settlements
      from public.acc_payment_allocations a
      join public.acc_payments p on p.id = a.payment_id and p.reversed_at is null
     where a.source_external_id is not null
     group by a.source_record_type, a.source_external_id) st
  join public.erp_financial_source_records r
    on r.tenant_id = 'alfarooque' and r.source_system = 'smartlife' and r.record_type = st.record_type and r.external_id = st.external_id;

comment on view public.acc_source_settlement_summary is
  'Imported SmartLife documents with live settlements recorded here (v19): source figures, settled, open, over_settled. Read-only.';

-- ------------------------------------------------------------------ access
-- Only the server (service role) may read the views or call these functions.
do $$
declare r text; f text; v text;
begin
  foreach v in array array['acc_document_register', 'acc_party_statement_lines', 'acc_source_settlement_summary'] loop
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.%I from %I', v, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant select on public.%I to service_role', v); end if;
  end loop;
  foreach f in array array['acc_source_settled(text,text)', 'acc_source_settlement_state(text,text)', 'acc_source_settlement_info(text,text)',
    'acc_record_source_settlement(jsonb,uuid)', 'acc_reverse_payment(uuid,text,uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

commit;

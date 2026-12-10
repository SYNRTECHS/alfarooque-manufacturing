-- ACCOUNTING v12: partial credit notes, debit notes and line-level returns on posted native documents.
-- ADDITIVE. Requires v05 (native documents) and v08 (register view). Never touches SmartLife-imported data.
--
-- A full reversal (v05 acc_reverse_invoice / acc_reverse_bill) cancels a whole document. This adds the partial case:
--   credit note  reduces what is owed on a posted sales invoice or purchase bill. Each line returns a quantity from one
--                original line (line-level return). Its amounts follow the v05 line rule (acc_compute_line), and the
--                last return of a line takes the exact remainder, so returning every unit always equals the original
--                to the halala. Goods go back into stock when the document has a warehouse and restock is not false.
--   debit note   increases what is owed: new charge lines priced like a draft line (tax code or rate). No stock effect.
-- One transaction posts the note, its number, its balanced journal entry, its stock movement and the new document
-- status. It is idempotent on the key and version-checked against the document.
--
-- Accounting effect (same posting-account keys as v05):
--   sales credit     Dr sales (net), Dr output_vat (VAT) / Cr receivables (total)
--   sales debit      Dr receivables (total) / Cr sales (net), Cr output_vat (VAT)
--   purchase credit  Dr payables (total) / Cr purchases (net), Cr input_vat (VAT)
--   purchase debit   Dr purchases (net), Dr input_vat (VAT) / Cr payables (total)
-- The document keeps its original amounts. adjusted_subtotal / adjusted_tax / adjusted_total hold the signed sum of its
-- notes, and the amount owed is total_amount + adjusted_total. Payment status, overpayment and the register use it.
--
-- Rules:
--   * only Posted / Partially Paid / Paid documents take notes; drafts and reversed documents do not;
--   * a credit note may not exceed what is still unpaid. Refunds of money already received are not implemented, so
--     reverse the payment first. This keeps receivables and payables from going negative;
--   * a document with notes cannot be fully reversed. Credit the remaining lines instead, so each note stays
--     the record of what happened;
--   * numbering: sales CN-/DN- (CN- shares the v05 credit-note sequence), purchases PCN-/PDN-.
--
-- Rollback (safe while no note exists; otherwise export first):
--   drop function if exists acc_issue_adjustment_note(jsonb, uuid), acc_adjustment_note_doc(uuid);
--   re-run v05's acc_refresh_document_status, acc_record_payment, acc_reverse_invoice, acc_reverse_bill and v08's view;
--   drop table if exists acc_adjustment_note_lines, acc_adjustment_notes;  (the added adjusted_* columns can stay)

-- ------------------------------------------------------------------ structure
create table if not exists acc_adjustment_notes (
  id uuid primary key default gen_random_uuid(),
  doc_type text not null check (doc_type in ('invoice', 'bill')),
  invoice_id uuid references acc_invoices(id) on delete restrict,
  bill_id uuid references acc_bills(id) on delete restrict,
  note_type text not null check (note_type in ('credit', 'debit')),
  note_number text unique,
  note_date date not null,
  reason text not null,
  subtotal numeric not null default 0 check (subtotal >= 0),
  tax_amount numeric not null default 0 check (tax_amount >= 0),
  total_amount numeric not null default 0 check (total_amount >= 0),
  restocked boolean not null default false,
  journal_entry_id uuid,
  idempotency_key text,
  created_by uuid,
  created_at timestamptz not null default now(),
  check ((doc_type = 'invoice' and invoice_id is not null and bill_id is null) or (doc_type = 'bill' and bill_id is not null and invoice_id is null))
);
create unique index if not exists acc_adjustment_notes_idempotency_uk on acc_adjustment_notes (idempotency_key) where idempotency_key is not null;
create index if not exists acc_adjustment_notes_invoice_idx on acc_adjustment_notes (invoice_id);
create index if not exists acc_adjustment_notes_bill_idx on acc_adjustment_notes (bill_id);

create table if not exists acc_adjustment_note_lines (
  id uuid primary key default gen_random_uuid(),
  note_id uuid not null references acc_adjustment_notes(id) on delete cascade,
  source_line_id uuid,             -- the invoice/bill line a credit returns from; null for a debit charge
  inv_product_id uuid,
  inv_material_id uuid,
  description text not null,
  qty numeric not null check (qty > 0),
  unit_price numeric not null check (unit_price >= 0),
  discount_pct numeric not null default 0,
  tax_rate numeric not null,
  tax_code_id uuid,
  line_gross numeric not null,
  line_discount numeric not null,
  line_net numeric not null,
  line_tax numeric not null,
  line_total numeric not null,
  restock_qty numeric not null default 0,
  sort_order integer not null
);
create index if not exists acc_adjustment_note_lines_note_idx on acc_adjustment_note_lines (note_id);
create index if not exists acc_adjustment_note_lines_source_idx on acc_adjustment_note_lines (source_line_id);

alter table acc_adjustment_notes enable row level security;
alter table acc_adjustment_note_lines enable row level security;

alter table acc_invoices
  add column if not exists adjusted_subtotal numeric not null default 0,
  add column if not exists adjusted_tax numeric not null default 0,
  add column if not exists adjusted_total numeric not null default 0;
alter table acc_bills
  add column if not exists adjusted_subtotal numeric not null default 0,
  add column if not exists adjusted_tax numeric not null default 0,
  add column if not exists adjusted_total numeric not null default 0;

-- ------------------------------------------------------------------ notes
create or replace function acc_adjustment_note_doc(p_id uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'note', to_jsonb(n),
    'lines', coalesce((select jsonb_agg(to_jsonb(l) order by l.sort_order) from acc_adjustment_note_lines l where l.note_id = n.id), '[]'::jsonb))
  from acc_adjustment_notes n where n.id = p_id
$$;

-- p_payload: { doc_type:'invoice'|'bill', doc_id, note_type:'credit'|'debit', reason, note_date?, expected_version,
--              idempotency_key, restock? (default true),
--              lines: credit → [{source_line_id, qty}], debit → [{description, qty, unit_price, discount_pct?, tax_code_id?|tax_rate?}] }
create or replace function acc_issue_adjustment_note(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_type text := p_payload->>'doc_type';
  v_doc uuid := nullif(p_payload->>'doc_id', '')::uuid;
  v_kind text := p_payload->>'note_type';
  v_reason text := nullif(trim(p_payload->>'reason'), '');
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_lines jsonb := p_payload->'lines';
  v_restock boolean := coalesce(nullif(p_payload->>'restock', '')::boolean, true);
  v_date date := coalesce(nullif(p_payload->>'note_date', '')::date, current_date);
  v_expected integer := nullif(p_payload->>'expected_version', '')::integer;
  v_status text; v_version integer; v_docno text; v_docdate date; v_party text; v_total numeric; v_adjusted numeric;
  v_wh uuid; v_wh_ok boolean;
  v_note acc_adjustment_notes%rowtype; v_existing acc_adjustment_notes%rowtype;
  v_line jsonb; v_src record; v_calc record; v_done record;
  v_qty numeric; v_net numeric; v_tax numeric; v_gross numeric; v_disc numeric; v_rate numeric; v_code uuid; v_desc text;
  v_sum_net numeric := 0; v_sum_tax numeric := 0; v_i integer := 0; v_restocked boolean := false;
  v_paid numeric; v_number text; v_entry uuid; v_sign integer;
  v_default_rate numeric := coalesce((select vat_rate from acc_settings limit 1), 15);
begin
  if v_type not in ('invoice', 'bill') or v_doc is null then raise exception 'ACC:INVALID_NOTE_TARGET'; end if;
  if v_kind not in ('credit', 'debit') then raise exception 'ACC:INVALID_NOTE_TYPE'; end if;
  if v_reason is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then raise exception 'ACC:NO_LINES'; end if;
  if v_key is not null then
    select * into v_existing from acc_adjustment_notes where idempotency_key = v_key;
    if found then
      if v_existing.doc_type <> v_type or coalesce(v_existing.invoice_id, v_existing.bill_id) <> v_doc then raise exception 'ACC:IDEMPOTENCY_KEY_REUSED'; end if;
      return acc_adjustment_note_doc(v_existing.id) || jsonb_build_object('replayed', true);
    end if;
  end if;

  if v_type = 'invoice' then
    select status, version, invoice_number, invoice_date, customer_name, total_amount, adjusted_total, warehouse_id
      into v_status, v_version, v_docno, v_docdate, v_party, v_total, v_adjusted, v_wh from acc_invoices where id = v_doc for update;
    v_wh_ok := v_wh is not null;
  else
    select status, version, bill_number, bill_date, vendor_name, total_amount, adjusted_total, destination_warehouse_id
      into v_status, v_version, v_docno, v_docdate, v_party, v_total, v_adjusted, v_wh from acc_bills where id = v_doc for update;
    v_wh_ok := v_wh is not null and (select destination_type from acc_bills where id = v_doc) = 'warehouse';
  end if;
  if v_status is null then raise exception 'ACC:NOT_FOUND'; end if;

  -- A concurrent retry with the same key passed the first check and waited on the document lock. The note it retries
  -- has now committed and bumped the version, so look again before the version check: a retry gets the stored note,
  -- not STALE_VERSION.
  if v_key is not null then
    select * into v_existing from acc_adjustment_notes where idempotency_key = v_key;
    if found then return acc_adjustment_note_doc(v_existing.id) || jsonb_build_object('replayed', true); end if;
  end if;

  if v_status not in ('Posted', 'Partially Paid', 'Paid') then raise exception 'ACC:NOT_ADJUSTABLE'; end if;
  if v_expected is null or v_expected <> v_version then raise exception 'ACC:STALE_VERSION'; end if;
  if v_date < v_docdate then raise exception 'ACC:INVALID_NOTE_DATE'; end if;

  insert into acc_adjustment_notes (doc_type, invoice_id, bill_id, note_type, note_date, reason, idempotency_key, created_by)
  values (v_type, case when v_type = 'invoice' then v_doc end, case when v_type = 'bill' then v_doc end, v_kind, v_date, v_reason, v_key, p_actor)
  returning * into v_note;

  for v_line in select value from jsonb_array_elements(v_lines) loop
    v_i := v_i + 1;
    v_qty := nullif(v_line->>'qty', '')::numeric;
    if v_qty is null or v_qty <= 0 or scale(v_qty) > 3 then raise exception 'ACC:INVALID_QTY'; end if;
    if v_kind = 'credit' then
      if nullif(v_line->>'source_line_id', '') is null then raise exception 'ACC:LINE_REQUIRED'; end if;
      if v_type = 'invoice' then
        select id, description, qty, unit_price, discount_pct, tax_rate, tax_code_id, line_net, line_tax, inv_product_id, null::uuid as inv_material_id
          into v_src from acc_invoice_lines where id = (v_line->>'source_line_id')::uuid and invoice_id = v_doc;
      else
        select id, description, qty, unit_price, discount_pct, tax_rate, tax_code_id, line_net, line_tax, inv_product_id, inv_material_id
          into v_src from acc_bill_lines where id = (v_line->>'source_line_id')::uuid and bill_id = v_doc;
      end if;
      if not found then raise exception 'ACC:UNKNOWN_LINE'; end if;
      if exists (select 1 from acc_adjustment_note_lines where note_id = v_note.id and source_line_id = v_src.id) then raise exception 'ACC:DUPLICATE_LINE'; end if;
      select coalesce(sum(l.qty), 0) qty, coalesce(sum(l.line_net), 0) net, coalesce(sum(l.line_tax), 0) tax into v_done
        from acc_adjustment_note_lines l join acc_adjustment_notes n on n.id = l.note_id
        where l.source_line_id = v_src.id and n.note_type = 'credit' and n.id <> v_note.id;
      if v_done.qty + v_qty > v_src.qty then raise exception 'ACC:QTY_EXCEEDS_REMAINING'; end if;
      select * into v_calc from acc_compute_line(v_qty, v_src.unit_price, v_src.discount_pct, v_src.tax_rate);
      v_gross := v_calc.gross;
      if v_done.qty + v_qty = v_src.qty then
        -- Last return of this line: the exact remainder, so all returns together equal the original line.
        v_net := v_src.line_net - v_done.net; v_tax := v_src.line_tax - v_done.tax;
      else
        v_net := v_calc.net; v_tax := v_calc.tax;
      end if;
      v_disc := v_gross - v_net;
      insert into acc_adjustment_note_lines (note_id, source_line_id, inv_product_id, inv_material_id, description, qty, unit_price, discount_pct,
                                             tax_rate, tax_code_id, line_gross, line_discount, line_net, line_tax, line_total, restock_qty, sort_order)
      values (v_note.id, v_src.id, v_src.inv_product_id, v_src.inv_material_id, v_src.description, v_qty, v_src.unit_price, v_src.discount_pct,
              v_src.tax_rate, v_src.tax_code_id, v_gross, v_disc, v_net, v_tax, v_net + v_tax,
              case when v_restock and v_wh_ok and (v_src.inv_product_id is not null or v_src.inv_material_id is not null) then v_qty else 0 end, v_i);
      if v_restock and v_wh_ok and (v_src.inv_product_id is not null or v_src.inv_material_id is not null) then
        v_restocked := true;
        if v_type = 'invoice' then
          perform acc_stock_move(v_wh, v_src.inv_product_id, null, v_qty, null, 'return_in', v_docno, 'acc_invoice_credit_note', v_note.id, p_actor);
        else
          perform acc_stock_move(v_wh, v_src.inv_product_id, v_src.inv_material_id, -v_qty, round(v_src.line_net / nullif(v_src.qty, 0), 4),
                                 'return_out', v_docno, 'acc_bill_credit_note', v_note.id, p_actor);
        end if;
      end if;
    else
      v_desc := nullif(trim(v_line->>'description'), '');
      if v_desc is null then raise exception 'ACC:LINE_DESCRIPTION_REQUIRED'; end if;
      v_code := nullif(v_line->>'tax_code_id', '')::uuid;
      if v_code is not null then
        select rate_pct into v_rate from acc_tax_codes where id = v_code and is_active;
        if not found then raise exception 'ACC:UNKNOWN_TAX_CODE'; end if;
      else
        v_rate := coalesce(nullif(v_line->>'tax_rate', '')::numeric, v_default_rate);
      end if;
      select * into v_calc from acc_compute_line(v_qty, nullif(v_line->>'unit_price', '')::numeric,
                                                 coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0), v_rate);
      v_gross := v_calc.gross; v_disc := v_calc.discount; v_net := v_calc.net; v_tax := v_calc.tax;
      insert into acc_adjustment_note_lines (note_id, description, qty, unit_price, discount_pct, tax_rate, tax_code_id,
                                             line_gross, line_discount, line_net, line_tax, line_total, sort_order)
      values (v_note.id, v_desc, v_qty, (v_line->>'unit_price')::numeric, coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0), v_rate, v_code,
              v_gross, v_disc, v_net, v_tax, v_net + v_tax, v_i);
    end if;
    v_sum_net := v_sum_net + v_net; v_sum_tax := v_sum_tax + v_tax;
  end loop;

  if v_sum_net + v_sum_tax <= 0 then raise exception 'ACC:NOTHING_TO_POST'; end if;
  if v_kind = 'credit' then
    select coalesce(sum(a.amount), 0) into v_paid from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
      where (case when v_type = 'invoice' then a.invoice_id else a.bill_id end) = v_doc and p.reversed_at is null;
    if v_sum_net + v_sum_tax > v_total + v_adjusted - v_paid then raise exception 'ACC:CREDIT_EXCEEDS_BALANCE'; end if;
  end if;

  v_number := acc_next_document_number(
    case v_type || ':' || v_kind when 'invoice:credit' then 'credit_note' when 'invoice:debit' then 'debit_note'
                                 when 'bill:credit' then 'bill_credit_note' else 'bill_debit_note' end,
    extract(year from v_date)::integer,
    case v_type || ':' || v_kind when 'invoice:credit' then 'CN-' when 'invoice:debit' then 'DN-' when 'bill:credit' then 'PCN-' else 'PDN-' end);
  v_entry := acc_post_journal(v_date,
    (case v_kind when 'credit' then 'Credit note ' else 'Debit note ' end) || v_number || ' on ' || v_docno || ' — ' || v_party,
    v_number, v_type || '_' || v_kind || '_note', v_note.id,
    case v_type || ':' || v_kind
      when 'invoice:credit' then jsonb_build_array(
        jsonb_build_object('key', 'sales', 'debit', v_sum_net, 'credit', 0, 'description', 'Sales returned / reduced'),
        jsonb_build_object('key', 'output_vat', 'debit', v_sum_tax, 'credit', 0, 'description', 'Output VAT reduced'),
        jsonb_build_object('key', 'receivables', 'debit', 0, 'credit', v_sum_net + v_sum_tax, 'description', v_party))
      when 'invoice:debit' then jsonb_build_array(
        jsonb_build_object('key', 'receivables', 'debit', v_sum_net + v_sum_tax, 'credit', 0, 'description', v_party),
        jsonb_build_object('key', 'sales', 'debit', 0, 'credit', v_sum_net, 'description', 'Additional sales charge'),
        jsonb_build_object('key', 'output_vat', 'debit', 0, 'credit', v_sum_tax, 'description', 'Output VAT'))
      when 'bill:credit' then jsonb_build_array(
        jsonb_build_object('key', 'payables', 'debit', v_sum_net + v_sum_tax, 'credit', 0, 'description', v_party),
        jsonb_build_object('key', 'purchases', 'debit', 0, 'credit', v_sum_net, 'description', 'Purchases returned / reduced'),
        jsonb_build_object('key', 'input_vat', 'debit', 0, 'credit', v_sum_tax, 'description', 'Input VAT reduced'))
      else jsonb_build_array(
        jsonb_build_object('key', 'purchases', 'debit', v_sum_net, 'credit', 0, 'description', 'Additional purchase charge'),
        jsonb_build_object('key', 'input_vat', 'debit', v_sum_tax, 'credit', 0, 'description', 'Input VAT'),
        jsonb_build_object('key', 'payables', 'debit', 0, 'credit', v_sum_net + v_sum_tax, 'description', v_party)) end,
    p_actor);

  update acc_adjustment_notes set note_number = v_number, subtotal = v_sum_net, tax_amount = v_sum_tax, total_amount = v_sum_net + v_sum_tax,
    restocked = v_restocked, journal_entry_id = v_entry where id = v_note.id;
  v_sign := case when v_kind = 'credit' then -1 else 1 end;
  if v_type = 'invoice' then
    update acc_invoices set adjusted_subtotal = adjusted_subtotal + v_sign * v_sum_net, adjusted_tax = adjusted_tax + v_sign * v_sum_tax,
      adjusted_total = adjusted_total + v_sign * (v_sum_net + v_sum_tax), version = version + 1, updated_at = now() where id = v_doc;
  else
    update acc_bills set adjusted_subtotal = adjusted_subtotal + v_sign * v_sum_net, adjusted_tax = adjusted_tax + v_sign * v_sum_tax,
      adjusted_total = adjusted_total + v_sign * (v_sum_net + v_sum_tax), version = version + 1, updated_at = now() where id = v_doc;
  end if;
  perform acc_refresh_document_status(v_type, v_doc);
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values (v_type, v_doc, v_kind || '_note', p_actor, jsonb_build_object('number', v_number, 'note_id', v_note.id, 'reason', v_reason,
          'subtotal', v_sum_net, 'tax', v_sum_tax, 'total', v_sum_net + v_sum_tax, 'restocked', v_restocked, 'journal_entry_id', v_entry));
  return acc_adjustment_note_doc(v_note.id);
end $$;

-- ------------------------------------------------------------------ v05 functions that must use the amount owed
-- Paid amount and status follow the live payments against total_amount + adjusted_total.
create or replace function acc_refresh_document_status(p_type text, p_id uuid) returns void language plpgsql as $$
declare v_paid numeric; v_total numeric; v_status text;
begin
  if p_type = 'invoice' then
    select coalesce(sum(a.amount), 0) into v_paid from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
      where a.invoice_id = p_id and p.reversed_at is null;
    select total_amount + adjusted_total, status into v_total, v_status from acc_invoices where id = p_id;
  else
    select coalesce(sum(a.amount), 0) into v_paid from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
      where a.bill_id = p_id and p.reversed_at is null;
    select total_amount + adjusted_total, status into v_total, v_status from acc_bills where id = p_id;
  end if;
  if v_status not in ('Posted', 'Partially Paid', 'Paid') then return; end if;
  v_status := case when v_paid <= 0 then 'Posted' when v_paid < v_total then 'Partially Paid' else 'Paid' end;
  if p_type = 'invoice' then update acc_invoices set paid_amount = v_paid, status = v_status, updated_at = now() where id = p_id;
  else update acc_bills set paid_amount = v_paid, status = v_status, updated_at = now() where id = p_id; end if;
end $$;

-- v05 body; only the amount owed (total_amount + adjusted_total) differs.
create or replace function acc_record_payment(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_type text := p_payload->>'doc_type';
  v_doc uuid := nullif(p_payload->>'doc_id', '')::uuid;
  v_amount numeric := nullif(p_payload->>'amount', '')::numeric;
  v_date date := coalesce(nullif(p_payload->>'payment_date', '')::date, current_date);
  v_acct text := coalesce(nullif(p_payload->>'account_key', ''), 'bank');
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_pay acc_payments%rowtype; v_status text; v_total numeric; v_paid numeric; v_party text; v_docno text; v_number text; v_entry uuid;
begin
  if v_type not in ('invoice', 'bill') or v_doc is null then raise exception 'ACC:INVALID_PAYMENT_TARGET'; end if;
  if v_acct not in ('cash', 'bank') then raise exception 'ACC:INVALID_PAYMENT_ACCOUNT'; end if;
  if v_amount is null or v_amount <= 0 or scale(v_amount) > 2 then raise exception 'ACC:INVALID_AMOUNT'; end if;
  if v_key is not null then
    select * into v_pay from acc_payments where idempotency_key = v_key;
    if found then return jsonb_build_object('payment', to_jsonb(v_pay), 'replayed', true); end if;
  end if;
  if v_type = 'invoice' then
    select status, total_amount + adjusted_total, customer_name, invoice_number into v_status, v_total, v_party, v_docno from acc_invoices where id = v_doc for update;
  else
    select status, total_amount + adjusted_total, vendor_name, bill_number into v_status, v_total, v_party, v_docno from acc_bills where id = v_doc for update;
  end if;
  if v_status is null then raise exception 'ACC:NOT_FOUND'; end if;
  if v_status not in ('Posted', 'Partially Paid') then raise exception 'ACC:NOT_PAYABLE'; end if;
  select coalesce(sum(a.amount), 0) into v_paid from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
    where (case when v_type = 'invoice' then a.invoice_id else a.bill_id end) = v_doc and p.reversed_at is null;
  if v_paid + v_amount > v_total then raise exception 'ACC:OVERPAYMENT'; end if;

  v_number := acc_next_document_number(case when v_type = 'invoice' then 'receipt' else 'payment' end, extract(year from v_date)::integer,
                case when v_type = 'invoice' then 'RCPT-' else 'PAY-' end);
  insert into acc_payments (payment_number, payment_type, payment_date, amount, currency, bank_account_id, reference, party_name,
                            invoice_id, bill_id, created_by, idempotency_key, account_key)
  values (v_number, case when v_type = 'invoice' then 'receipt' else 'payment' end, v_date, v_amount, 'SAR',
          nullif(p_payload->>'bank_account_id', '')::uuid, nullif(trim(p_payload->>'reference'), ''), v_party,
          case when v_type = 'invoice' then v_doc end, case when v_type = 'bill' then v_doc end, p_actor, v_key, v_acct)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning * into v_pay;
  if not found then
    select * into v_pay from acc_payments where idempotency_key = v_key;
    return jsonb_build_object('payment', to_jsonb(v_pay), 'replayed', true);
  end if;
  insert into acc_payment_allocations (payment_id, invoice_id, bill_id, amount)
  values (v_pay.id, case when v_type = 'invoice' then v_doc end, case when v_type = 'bill' then v_doc end, v_amount);
  v_entry := acc_post_journal(v_date, (case when v_type = 'invoice' then 'Receipt ' else 'Payment ' end) || v_number || ' for ' || v_docno, v_number, 'payment', v_pay.id,
    case when v_type = 'invoice' then jsonb_build_array(
        jsonb_build_object('key', v_acct, 'debit', v_amount, 'credit', 0, 'description', v_party),
        jsonb_build_object('key', 'receivables', 'debit', 0, 'credit', v_amount, 'description', v_docno))
      else jsonb_build_array(
        jsonb_build_object('key', 'payables', 'debit', v_amount, 'credit', 0, 'description', v_docno),
        jsonb_build_object('key', v_acct, 'debit', 0, 'credit', v_amount, 'description', v_party)) end, p_actor);
  update acc_payments set journal_entry_id = v_entry where id = v_pay.id returning * into v_pay;
  perform acc_refresh_document_status(v_type, v_doc);
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', v_pay.id, 'record', p_actor, jsonb_build_object('doc_type', v_type, 'doc_id', v_doc, 'amount', v_amount, 'number', v_number));
  return jsonb_build_object('payment', to_jsonb(v_pay));
end $$;

-- v05 bodies plus one rule: a document with credit or debit notes is not fully reversed.
create or replace function acc_reverse_invoice(p_id uuid, p_reason text, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_inv acc_invoices%rowtype; v_cn text; v_entry uuid; v_line record;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_inv from acc_invoices where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_inv.status = 'Reversed' then return acc_invoice_doc(p_id) || jsonb_build_object('replayed', true); end if;
  if v_inv.status not in ('Posted') then
    if v_inv.status in ('Partially Paid', 'Paid') then raise exception 'ACC:HAS_PAYMENTS'; end if;
    raise exception 'ACC:NOT_REVERSIBLE';
  end if;
  if exists (select 1 from acc_adjustment_notes where invoice_id = p_id) then raise exception 'ACC:HAS_ADJUSTMENT_NOTES'; end if;
  if p_expected_version is null or p_expected_version <> v_inv.version then raise exception 'ACC:STALE_VERSION'; end if;
  v_cn := acc_next_document_number('credit_note', extract(year from current_date)::integer, 'CN-');
  v_entry := acc_post_journal(current_date, 'Credit note ' || v_cn || ' reversing ' || v_inv.invoice_number, v_cn, 'invoice_reversal', p_id,
    jsonb_build_array(
      jsonb_build_object('key', 'receivables', 'debit', 0, 'credit', v_inv.total_amount, 'description', v_inv.customer_name),
      jsonb_build_object('key', 'sales', 'debit', v_inv.subtotal, 'credit', 0, 'description', 'Sales reversed'),
      jsonb_build_object('key', 'output_vat', 'debit', v_inv.tax_amount, 'credit', 0, 'description', 'Output VAT reversed')),
    p_actor, v_inv.journal_entry_id);
  if v_inv.warehouse_id is not null then
    for v_line in select inv_product_id, sum(qty) qty from acc_invoice_lines where invoice_id = p_id and inv_product_id is not null group by inv_product_id loop
      perform acc_stock_move(v_inv.warehouse_id, v_line.inv_product_id, null, v_line.qty, null, 'return_in', v_cn, 'acc_invoice_reversal', p_id, p_actor);
    end loop;
  end if;
  update acc_invoices set status = 'Reversed', reversed_at = now(), reversal_reason = trim(p_reason), credit_note_number = v_cn,
    reversal_entry_id = v_entry, version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('invoice', p_id, 'reverse', p_actor, jsonb_build_object('reason', trim(p_reason), 'credit_note', v_cn, 'journal_entry_id', v_entry));
  return acc_invoice_doc(p_id);
end $$;

create or replace function acc_reverse_bill(p_id uuid, p_reason text, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_bill acc_bills%rowtype; v_entry uuid; v_line record;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_bill from acc_bills where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_bill.status = 'Reversed' then return acc_bill_doc(p_id) || jsonb_build_object('replayed', true); end if;
  if v_bill.status <> 'Posted' then
    if v_bill.status in ('Partially Paid', 'Paid') then raise exception 'ACC:HAS_PAYMENTS'; end if;
    raise exception 'ACC:NOT_REVERSIBLE';
  end if;
  if exists (select 1 from acc_adjustment_notes where bill_id = p_id) then raise exception 'ACC:HAS_ADJUSTMENT_NOTES'; end if;
  if p_expected_version is null or p_expected_version <> v_bill.version then raise exception 'ACC:STALE_VERSION'; end if;
  v_entry := acc_post_journal(current_date, 'Reversal of purchase bill ' || v_bill.bill_number, v_bill.bill_number, 'bill_reversal', p_id,
    jsonb_build_array(
      jsonb_build_object('key', 'purchases', 'debit', 0, 'credit', v_bill.subtotal, 'description', 'Purchases reversed'),
      jsonb_build_object('key', 'input_vat', 'debit', 0, 'credit', v_bill.tax_amount, 'description', 'Input VAT reversed'),
      jsonb_build_object('key', 'payables', 'debit', v_bill.total_amount, 'credit', 0, 'description', v_bill.vendor_name)),
    p_actor, v_bill.journal_entry_id);
  if v_bill.destination_type = 'warehouse' and v_bill.destination_warehouse_id is not null then
    for v_line in select inv_product_id, inv_material_id, sum(qty) qty, round(sum(line_net) / nullif(sum(qty), 0), 4) unit_cost
                  from acc_bill_lines where bill_id = p_id and (inv_product_id is not null or inv_material_id is not null)
                  group by inv_product_id, inv_material_id loop
      perform acc_stock_move(v_bill.destination_warehouse_id, v_line.inv_product_id, v_line.inv_material_id, -v_line.qty, v_line.unit_cost,
                             'return_out', v_bill.bill_number, 'acc_bill_reversal', p_id, p_actor);
    end loop;
  end if;
  update acc_bills set status = 'Reversed', reversed_at = now(), reversal_reason = trim(p_reason), reversal_entry_id = v_entry,
    version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('bill', p_id, 'reverse', p_actor, jsonb_build_object('reason', trim(p_reason), 'journal_entry_id', v_entry));
  return acc_bill_doc(p_id);
end $$;

-- ------------------------------------------------------------------ register (v08 view, native amounts net of notes)
-- Native rows show the amount owed after notes (original + adjusted), so the register agrees with the dashboard and
-- VAT, which count the original on its date and each note on its own date. search_text also finds note numbers.
-- New column at the end: adjusted (the document has credit or debit notes).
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
)
select
  'sale'::text as doc_type, 'native'::text as source, 'native:' || i.id::text as doc_key, i.id as native_id,
  null::text as external_id, i.invoice_number as number, i.customer_name as party, i.invoice_date as doc_date,
  i.due_date, i.currency, i.subtotal + i.adjusted_subtotal as subtotal, i.tax_amount + i.adjusted_tax as vat_amount,
  i.total_amount + i.adjusted_total as total_amount,
  coalesce(i.paid_amount, 0) as paid_amount,
  case when i.status in ('Draft', 'Reversed') then 0 else greatest(i.total_amount + i.adjusted_total - coalesce(i.paid_amount, 0), 0) end as balance_amount,
  i.status, null::text as source_status, i.version, i.posted_at, i.reversed_at, i.credit_note_number as reversal_number,
  case when i.status in ('Draft', 'Reversed') or i.posted_at is null then false when s.cutover_date is null then false
       else i.invoice_date >= s.cutover_date end as in_totals,
  case when i.status = 'Draft' or i.posted_at is null then 'draft' when s.cutover_date is null then 'native_no_cutover'
       when i.invoice_date < s.cutover_date then 'native_before_cutover' when i.status = 'Reversed' then 'reversed'
       else 'counted' end as totals_reason,
  i.created_at,
  lower(concat_ws(' ', i.invoice_number, i.customer_name, i.credit_note_number, nn.numbers)) as search_text,
  false as corrected, false as correction_conflict, null::text as source_party, null::text as local_note,
  nn.doc_id is not null as adjusted
from public.acc_invoices i cross join s left join nn on nn.doc_id = i.id
union all
select
  'purchase', 'native', 'native:' || b.id::text, b.id, null, b.bill_number, b.vendor_name, b.bill_date, b.due_date,
  b.currency, b.subtotal + b.adjusted_subtotal, b.tax_amount + b.adjusted_tax, b.total_amount + b.adjusted_total, coalesce(b.paid_amount, 0),
  case when b.status in ('Draft', 'Reversed') then 0 else greatest(b.total_amount + b.adjusted_total - coalesce(b.paid_amount, 0), 0) end,
  b.status, null, b.version, b.posted_at, b.reversed_at, null,
  case when b.status in ('Draft', 'Reversed') or b.posted_at is null then false when s.cutover_date is null then false
       else b.bill_date >= s.cutover_date end,
  case when b.status = 'Draft' or b.posted_at is null then 'draft' when s.cutover_date is null then 'native_no_cutover'
       when b.bill_date < s.cutover_date then 'native_before_cutover' when b.status = 'Reversed' then 'reversed'
       else 'counted' end,
  b.created_at, lower(concat_ws(' ', b.bill_number, b.vendor_name, nn.numbers)),
  false, false, null, null,
  nn.doc_id is not null
from public.acc_bills b cross join s left join nn on nn.doc_id = b.id
union all
select
  case r.record_type when 'sales_invoice' then 'sale' else 'purchase' end,
  'smartlife', 'smartlife:' || r.external_id, null, r.external_id, r.source_reference,
  coalesce(c.party_local, r.party_name), r.record_date, coalesce(c.due_local::date, r.due_date),
  r.currency, r.subtotal, r.vat_amount, r.total_amount, r.paid_amount, r.balance_amount,
  case lower(coalesce(r.source_status, ''))
    when 'paid' then 'Paid' when 'partial' then 'Partially Paid' when 'due' then 'Unpaid' when 'pending' then 'Unpaid'
    else case when r.total_amount > 0 and r.balance_amount <= 0 then 'Paid'
              when r.paid_amount > 0 then 'Partially Paid' else 'Unpaid' end end,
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
  false
from public.erp_financial_source_records r cross join s
left join c on c.record_type = r.record_type and c.external_id = r.external_id
where r.tenant_id = 'alfarooque' and r.source_system = 'smartlife'
  and r.record_type in ('sales_invoice', 'purchase_invoice');

comment on view public.acc_document_register is
  'Unified sales/purchase register (v12): native documents net of credit/debit notes + imported SmartLife history with local corrections. Read-only.';
-- Only the server (service role) may read the view or call these functions.
do $$
declare r text; f text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on public.acc_document_register from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant select on public.acc_document_register to service_role; end if;
  foreach f in array array['acc_issue_adjustment_note(jsonb,uuid)', 'acc_adjustment_note_doc(uuid)',
    'acc_refresh_document_status(text,uuid)', 'acc_record_payment(jsonb,uuid)',
    'acc_reverse_invoice(uuid,text,integer,uuid)', 'acc_reverse_bill(uuid,text,integer,uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

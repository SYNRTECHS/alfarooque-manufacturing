-- ACCOUNTING v05: native (Alfarooque-owned) sales invoices and purchase bills.
-- ADDITIVE. Never touches SmartLife-imported data (erp_financial_source_records / crm_record_mappings).
--
-- Lifecycle:  Draft --post--> Posted --payments--> Partially Paid / Paid
--                               \--reverse (no live payments)--> Reversed  (original kept; linked reversal journal/stock)
-- Posting is one transaction: document number, balanced journal entry, stock movement (where applicable) and status.
-- Every state change is version-checked, idempotent on retry and audited.
--
-- Release gates (all default OFF, so applying this migration alone gives a DRAFT-ONLY system):
--   acc_settings.native_bill_posting_enabled     purchase bills can be posted
--   acc_settings.native_invoice_issuing_enabled  sales invoices can be posted (keep OFF until ZATCA Phase 2 exists)
--   acc_posting_accounts                         every posting needs its mapped accounts, else ACC:POSTING_ACCOUNT_MISSING
--   acc_settings.cutover_date                    native documents dated on/after it count in totals (reports read it)
--
-- Rollback (safe while no native document has been posted; otherwise export first):
--   drop function if exists acc_save_invoice, acc_post_invoice, acc_reverse_invoice, acc_delete_draft_invoice, acc_invoice_doc,
--     acc_save_bill, acc_post_bill, acc_reverse_bill, acc_delete_draft_bill, acc_bill_doc, acc_record_payment, acc_reverse_payment,
--     acc_refresh_document_status, acc_post_journal, acc_stock_move, acc_compute_line, acc_next_document_number;
--   drop table if exists acc_document_audit, acc_document_sequences, acc_posting_accounts;
--   restore the two status checks from inv-schema-v04 (only if no row uses 'Posted' or 'Reversed').
--   Added columns are nullable/defaulted and can stay.

-- ------------------------------------------------------------------ structure
create table if not exists acc_payment_allocations (
  id uuid primary key default gen_random_uuid(),
  payment_id uuid references acc_payments(id) on delete cascade,
  invoice_id uuid references acc_invoices(id) on delete restrict,
  bill_id uuid references acc_bills(id) on delete restrict,
  amount numeric not null default 0,
  created_at timestamptz not null default now()
);

alter table acc_invoices
  add column if not exists source text not null default 'native',
  add column if not exists idempotency_key text,
  add column if not exists version integer not null default 1,
  add column if not exists posted_at timestamptz,
  add column if not exists reversed_at timestamptz,
  add column if not exists reversal_reason text,
  add column if not exists credit_note_number text,
  add column if not exists journal_entry_id uuid,
  add column if not exists reversal_entry_id uuid,
  add column if not exists paid_amount numeric not null default 0,
  add column if not exists discount_amount numeric not null default 0,
  add column if not exists warehouse_id uuid,
  add column if not exists customer_vat_number text;

alter table acc_bills
  add column if not exists source text not null default 'native',
  add column if not exists idempotency_key text,
  add column if not exists version integer not null default 1,
  add column if not exists posted_at timestamptz,
  add column if not exists reversed_at timestamptz,
  add column if not exists reversal_reason text,
  add column if not exists journal_entry_id uuid,
  add column if not exists reversal_entry_id uuid,
  add column if not exists paid_amount numeric not null default 0,
  add column if not exists discount_amount numeric not null default 0,
  add column if not exists vendor_vat_number text,
  add column if not exists destination_type text,
  add column if not exists destination_warehouse_id uuid,
  add column if not exists asset_category text;

alter table acc_invoice_lines
  add column if not exists discount_pct numeric not null default 0,
  add column if not exists tax_code_id uuid,
  add column if not exists line_gross numeric,
  add column if not exists line_discount numeric,
  add column if not exists line_net numeric,
  add column if not exists line_tax numeric;

alter table acc_bill_lines
  add column if not exists discount_pct numeric not null default 0,
  add column if not exists tax_code_id uuid,
  add column if not exists line_gross numeric,
  add column if not exists line_discount numeric,
  add column if not exists line_net numeric,
  add column if not exists line_tax numeric;

alter table acc_payments
  add column if not exists idempotency_key text,
  add column if not exists account_key text,
  add column if not exists journal_entry_id uuid,
  add column if not exists reversed_at timestamptz,
  add column if not exists reversal_reason text,
  add column if not exists reversal_entry_id uuid;

alter table acc_journal_entries
  add column if not exists source_type text,
  add column if not exists source_id uuid,
  add column if not exists reverses_entry_id uuid;

alter table acc_settings
  add column if not exists native_invoice_issuing_enabled boolean not null default false,
  add column if not exists native_bill_posting_enabled boolean not null default false,
  add column if not exists cutover_date date;

-- Status vocabularies gain the two real outcomes. Old values stay valid for the currently deployed app.
alter table acc_invoices drop constraint if exists acc_invoices_status_check;
alter table acc_invoices add constraint acc_invoices_status_check
  check (status in ('Draft', 'Sent', 'Paid', 'Overdue', 'Cancelled', 'Partially Paid', 'Posted', 'Reversed'));
alter table acc_bills drop constraint if exists acc_bills_status_check;
alter table acc_bills add constraint acc_bills_status_check
  check (status in ('Draft', 'Unpaid', 'Paid', 'Overdue', 'Cancelled', 'Partially Paid', 'Posted', 'Reversed'));

create unique index if not exists acc_invoices_idempotency_uk on acc_invoices (idempotency_key) where idempotency_key is not null;
create unique index if not exists acc_bills_idempotency_uk on acc_bills (idempotency_key) where idempotency_key is not null;
create unique index if not exists acc_payments_idempotency_uk on acc_payments (idempotency_key) where idempotency_key is not null;
create index if not exists acc_journal_entries_source_idx on acc_journal_entries (source_type, source_id);
create index if not exists acc_journal_lines_entry_idx on acc_journal_lines (entry_id);
create index if not exists acc_payment_allocations_invoice_idx on acc_payment_allocations (invoice_id);
create index if not exists acc_payment_allocations_bill_idx on acc_payment_allocations (bill_id);

create table if not exists acc_document_sequences (
  doc_type text not null,
  seq_year integer not null,
  last_no bigint not null default 0,
  primary key (doc_type, seq_year)
);

create table if not exists acc_posting_accounts (
  key text primary key check (key in ('sales', 'output_vat', 'receivables', 'purchases', 'input_vat', 'payables', 'inventory', 'cash', 'bank')),
  account_id uuid not null references acc_chart_of_accounts(id),
  updated_at timestamptz not null default now()
);

create table if not exists acc_document_audit (
  id bigint generated always as identity primary key,
  doc_type text not null check (doc_type in ('invoice', 'bill', 'payment')),
  doc_id uuid not null,
  action text not null,
  actor uuid,
  detail jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);
create index if not exists acc_document_audit_doc_idx on acc_document_audit (doc_type, doc_id, at);

alter table acc_document_sequences enable row level security;
alter table acc_document_audit enable row level security;
alter table acc_posting_accounts enable row level security;

-- ------------------------------------------------------------------ helpers
-- Gap-free: the counter row is updated inside the posting transaction, so a rollback also rolls the number back.
create or replace function acc_next_document_number(p_type text, p_year integer, p_prefix text)
returns text language plpgsql as $$
declare n bigint;
begin
  insert into acc_document_sequences (doc_type, seq_year, last_no) values (p_type, p_year, 1)
  on conflict (doc_type, seq_year) do update set last_no = acc_document_sequences.last_no + 1
  returning last_no into n;
  -- PREFIX-YEAR-00001; a configured prefix without a trailing separator ("INV") gets a dash.
  return case when p_prefix ~ '[-/_]$' then p_prefix else p_prefix || '-' end || p_year::text || '-' || lpad(n::text, 5, '0');
end $$;

-- Single definition of the line rule; apps/accounting/lib/documentMath.js must agree (tested).
create or replace function acc_compute_line(p_qty numeric, p_price numeric, p_pct numeric, p_rate numeric)
returns table (gross numeric, discount numeric, net numeric, tax numeric, total numeric)
language plpgsql immutable as $$
declare g numeric; n numeric; t numeric;
begin
  if p_qty is null or p_qty <= 0 then raise exception 'ACC:INVALID_QTY'; end if;
  if p_price is null or p_price < 0 then raise exception 'ACC:INVALID_PRICE'; end if;
  if p_pct is null or p_pct < 0 or p_pct > 100 then raise exception 'ACC:INVALID_DISCOUNT'; end if;
  if p_rate is null or p_rate < 0 or p_rate > 100 then raise exception 'ACC:INVALID_TAX_RATE'; end if;
  if scale(p_qty) > 3 or scale(p_price) > 4 or scale(p_pct) > 4 or scale(p_rate) > 4 then raise exception 'ACC:TOO_MANY_DECIMALS'; end if;
  g := round(p_qty * p_price, 2);
  n := round(p_qty * p_price * (1 - p_pct / 100), 2);
  t := round(n * p_rate / 100, 2);
  return query select g, g - n, n, t, n + t;
end $$;

-- Balanced journal entry from [{key, debit, credit, description}]. Zero lines are skipped.
create or replace function acc_post_journal(p_date date, p_description text, p_reference text, p_source_type text, p_source_id uuid,
                                            p_lines jsonb, p_actor uuid, p_reverses uuid default null)
returns uuid language plpgsql as $$
declare v_id uuid; v_line jsonb; v_account uuid; v_dr numeric := 0; v_cr numeric := 0; v_number text;
begin
  for v_line in select value from jsonb_array_elements(p_lines) loop
    v_dr := v_dr + coalesce((v_line->>'debit')::numeric, 0);
    v_cr := v_cr + coalesce((v_line->>'credit')::numeric, 0);
  end loop;
  if v_dr <> v_cr or v_dr <= 0 then raise exception 'ACC:UNBALANCED_JOURNAL'; end if;
  v_number := acc_next_document_number('journal', extract(year from p_date)::integer,
                coalesce(nullif((select journal_prefix from acc_settings limit 1), ''), 'JE-'));
  insert into acc_journal_entries (journal_number, entry_date, description, reference, status, currency, total_debit, total_credit,
                                   created_by, posted_at, source_type, source_id, reverses_entry_id)
  values (v_number, p_date, p_description, p_reference, 'Posted', 'SAR', v_dr, v_cr, p_actor, now(), p_source_type, p_source_id, p_reverses)
  returning id into v_id;
  for v_line in select value from jsonb_array_elements(p_lines) loop
    if coalesce((v_line->>'debit')::numeric, 0) = 0 and coalesce((v_line->>'credit')::numeric, 0) = 0 then continue; end if;
    select account_id into v_account from acc_posting_accounts where key = v_line->>'key';
    if v_account is null then raise exception 'ACC:POSTING_ACCOUNT_MISSING:%', v_line->>'key'; end if;
    insert into acc_journal_lines (entry_id, account_id, description, debit, credit)
    values (v_id, v_account, v_line->>'description', coalesce((v_line->>'debit')::numeric, 0), coalesce((v_line->>'credit')::numeric, 0));
  end loop;
  return v_id;
end $$;

-- Stock change for one product or material in one warehouse (p_qty_change signed). Mirrors apps/inventory/lib/stockSync.js:
-- per-warehouse row in inv_stock, a movement row, and the denormalised total on inv_products/inv_materials.
create or replace function acc_stock_move(p_warehouse uuid, p_product uuid, p_material uuid, p_qty_change numeric, p_unit_cost numeric,
                                          p_type text, p_reference text, p_ref_type text, p_ref_id uuid, p_actor uuid)
returns void language plpgsql as $$
declare v_stock inv_stock%rowtype; v_new numeric; v_total numeric;
begin
  if p_warehouse is null or (p_product is null and p_material is null) or p_qty_change = 0 then return; end if;
  if p_product is not null then
    select * into v_stock from inv_stock where product_id = p_product and warehouse_id = p_warehouse for update;
  else
    select * into v_stock from inv_stock where material_id = p_material and warehouse_id = p_warehouse for update;
  end if;
  if not found then
    if p_qty_change < 0 then raise exception 'ACC:INSUFFICIENT_STOCK'; end if;
    insert into inv_stock (product_id, material_id, warehouse_id, qty_on_hand, qty_reserved, avg_cost, last_cost, updated_at)
    values (p_product, case when p_product is null then p_material end, p_warehouse, p_qty_change, 0, coalesce(p_unit_cost, 0), p_unit_cost, now());
  else
    v_new := v_stock.qty_on_hand + p_qty_change;
    if v_new < 0 then raise exception 'ACC:INSUFFICIENT_STOCK'; end if;
    update inv_stock set qty_on_hand = v_new,
      avg_cost = case when p_qty_change > 0 and v_new > 0 then round((v_stock.qty_on_hand * v_stock.avg_cost + p_qty_change * coalesce(p_unit_cost, v_stock.avg_cost)) / v_new, 4) else avg_cost end,
      last_cost = case when p_qty_change > 0 then coalesce(p_unit_cost, last_cost) else last_cost end,
      updated_at = now()
    where id = v_stock.id;
  end if;
  insert into inv_stock_movements (product_id, material_id, warehouse_id, movement_type, qty, unit_cost, reference, reference_type, reference_id, created_by)
  values (p_product, case when p_product is null then p_material end, p_warehouse, p_type, abs(p_qty_change), p_unit_cost, p_reference, p_ref_type, p_ref_id, p_actor);
  if p_product is not null then
    select coalesce(sum(qty_on_hand), 0) into v_total from inv_stock where product_id = p_product;
    update inv_products set qty_on_hand = v_total, updated_at = now() where id = p_product;
  else
    select coalesce(sum(qty_on_hand), 0) into v_total from inv_stock where material_id = p_material;
    update inv_materials set qty_on_hand = v_total, updated_at = now() where id = p_material;
  end if;
end $$;

-- Paid amount and status follow the live (non-reversed) payments.
create or replace function acc_refresh_document_status(p_type text, p_id uuid) returns void language plpgsql as $$
declare v_paid numeric; v_total numeric; v_status text;
begin
  if p_type = 'invoice' then
    select coalesce(sum(a.amount), 0) into v_paid from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
      where a.invoice_id = p_id and p.reversed_at is null;
    select total_amount, status into v_total, v_status from acc_invoices where id = p_id;
  else
    select coalesce(sum(a.amount), 0) into v_paid from acc_payment_allocations a join acc_payments p on p.id = a.payment_id
      where a.bill_id = p_id and p.reversed_at is null;
    select total_amount, status into v_total, v_status from acc_bills where id = p_id;
  end if;
  if v_status not in ('Posted', 'Partially Paid', 'Paid') then return; end if;
  v_status := case when v_paid <= 0 then 'Posted' when v_paid < v_total then 'Partially Paid' else 'Paid' end;
  if p_type = 'invoice' then update acc_invoices set paid_amount = v_paid, status = v_status, updated_at = now() where id = p_id;
  else update acc_bills set paid_amount = v_paid, status = v_status, updated_at = now() where id = p_id; end if;
end $$;

-- ------------------------------------------------------------------ invoices
create or replace function acc_invoice_doc(p_id uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'invoice', to_jsonb(i),
    'lines', coalesce((select jsonb_agg(to_jsonb(l) order by l.sort_order) from acc_invoice_lines l where l.invoice_id = i.id), '[]'::jsonb))
  from acc_invoices i where i.id = p_id
$$;

create or replace function acc_save_invoice(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_name text := nullif(trim(p_payload->>'customer_name'), '');
  v_lines jsonb := p_payload->'lines';
  v_inv acc_invoices%rowtype;
  v_line jsonb; v_i integer := 0; v_calc record; v_rate numeric; v_code uuid; v_desc text;
  v_default_rate numeric := coalesce((select vat_rate from acc_settings limit 1), 15);
  v_net numeric := 0; v_disc numeric := 0; v_tax numeric := 0; v_total numeric := 0;
  v_action text;
begin
  if v_name is null then raise exception 'ACC:CUSTOMER_REQUIRED'; end if;
  if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then raise exception 'ACC:NO_LINES'; end if;

  if v_id is null then
    if v_key is not null then
      select * into v_inv from acc_invoices where idempotency_key = v_key;
      if found then return acc_invoice_doc(v_inv.id) || jsonb_build_object('replayed', true); end if;
    end if;
    insert into acc_invoices (customer_name, invoice_date, status, idempotency_key, created_by, source, version)
    values (v_name, coalesce(nullif(p_payload->>'invoice_date', '')::date, current_date), 'Draft', v_key, p_actor, 'native', 1)
    on conflict (idempotency_key) where idempotency_key is not null do nothing
    returning * into v_inv;
    if not found then
      select * into v_inv from acc_invoices where idempotency_key = v_key;
      return acc_invoice_doc(v_inv.id) || jsonb_build_object('replayed', true);
    end if;
    v_action := 'create';
  else
    select * into v_inv from acc_invoices where id = v_id for update;
    if not found then raise exception 'ACC:NOT_FOUND'; end if;
    if v_inv.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
    if nullif(p_payload->>'expected_version', '') is null or (p_payload->>'expected_version')::integer <> v_inv.version then
      raise exception 'ACC:STALE_VERSION';
    end if;
    delete from acc_invoice_lines where invoice_id = v_id;
    v_action := 'update';
  end if;

  for v_line in select value from jsonb_array_elements(v_lines) loop
    v_i := v_i + 1;
    v_desc := nullif(trim(v_line->>'description'), '');
    if v_desc is null then raise exception 'ACC:LINE_DESCRIPTION_REQUIRED'; end if;
    v_code := nullif(v_line->>'tax_code_id', '')::uuid;
    if v_code is not null then
      select rate_pct into v_rate from acc_tax_codes where id = v_code and is_active;
      if not found then raise exception 'ACC:UNKNOWN_TAX_CODE'; end if;
    else
      v_rate := coalesce(nullif(v_line->>'tax_rate', '')::numeric, v_default_rate);
    end if;
    select * into v_calc from acc_compute_line(
      nullif(v_line->>'qty', '')::numeric, nullif(v_line->>'unit_price', '')::numeric,
      coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0), v_rate);
    insert into acc_invoice_lines (invoice_id, inv_product_id, description, qty, unit_price, discount_pct, tax_rate, tax_code_id,
                                   line_gross, line_discount, line_net, line_tax, line_total, sort_order)
    values (v_inv.id, nullif(v_line->>'inv_product_id', '')::uuid, v_desc, (v_line->>'qty')::numeric, (v_line->>'unit_price')::numeric,
            coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0), v_rate, v_code,
            v_calc.gross, v_calc.discount, v_calc.net, v_calc.tax, v_calc.total, v_i);
    v_net := v_net + v_calc.net; v_disc := v_disc + v_calc.discount; v_tax := v_tax + v_calc.tax; v_total := v_total + v_calc.total;
  end loop;

  update acc_invoices set
    customer_name = v_name,
    customer_email = nullif(trim(p_payload->>'customer_email'), ''),
    customer_address = nullif(trim(p_payload->>'customer_address'), ''),
    customer_vat_number = nullif(trim(p_payload->>'customer_vat_number'), ''),
    invoice_date = coalesce(nullif(p_payload->>'invoice_date', '')::date, invoice_date),
    due_date = nullif(p_payload->>'due_date', '')::date,
    currency = coalesce(nullif(trim(p_payload->>'currency'), ''), 'SAR'),
    notes = nullif(trim(p_payload->>'notes'), ''),
    project_id = nullif(p_payload->>'project_id', '')::uuid,
    warehouse_id = nullif(p_payload->>'warehouse_id', '')::uuid,
    subtotal = v_net, discount_amount = v_disc, tax_amount = v_tax, total_amount = v_total,
    version = case when v_action = 'update' then version + 1 else version end,
    updated_at = now()
  where id = v_inv.id;

  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('invoice', v_inv.id, v_action, p_actor, jsonb_build_object('lines', v_i, 'total', v_total));
  return acc_invoice_doc(v_inv.id);
end $$;

-- Post: number + journal (Dr receivables / Cr sales, Cr output VAT) + stock issue for product lines when a warehouse is set.
-- Periodic inventory (SmartLife setting): no cost-of-sales entry at sale time.
create or replace function acc_post_invoice(p_id uuid, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_inv acc_invoices%rowtype; v_number text; v_entry uuid; v_line record;
begin
  select * into v_inv from acc_invoices where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_inv.posted_at is not null and v_inv.status in ('Posted', 'Partially Paid', 'Paid') then
    return acc_invoice_doc(p_id) || jsonb_build_object('replayed', true);
  end if;
  if v_inv.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if not coalesce((select native_invoice_issuing_enabled from acc_settings limit 1), false) then raise exception 'ACC:ISSUING_DISABLED'; end if;
  if p_expected_version is null or p_expected_version <> v_inv.version then raise exception 'ACC:STALE_VERSION'; end if;
  if not exists (select 1 from acc_invoice_lines where invoice_id = p_id) or coalesce(v_inv.total_amount, 0) <= 0 then raise exception 'ACC:NOTHING_TO_POST'; end if;

  v_number := acc_next_document_number('invoice', extract(year from v_inv.invoice_date)::integer,
                coalesce(nullif((select invoice_prefix from acc_settings limit 1), ''), 'INV-'));
  v_entry := acc_post_journal(v_inv.invoice_date, 'Sales invoice ' || v_number || ' — ' || v_inv.customer_name, v_number, 'invoice', p_id,
    jsonb_build_array(
      jsonb_build_object('key', 'receivables', 'debit', v_inv.total_amount, 'credit', 0, 'description', v_inv.customer_name),
      jsonb_build_object('key', 'sales', 'debit', 0, 'credit', v_inv.subtotal, 'description', 'Net sales'),
      jsonb_build_object('key', 'output_vat', 'debit', 0, 'credit', v_inv.tax_amount, 'description', 'Output VAT')), p_actor);
  if v_inv.warehouse_id is not null then
    for v_line in select inv_product_id, sum(qty) qty from acc_invoice_lines where invoice_id = p_id and inv_product_id is not null group by inv_product_id loop
      perform acc_stock_move(v_inv.warehouse_id, v_line.inv_product_id, null, -v_line.qty, null, 'issue', v_number, 'acc_invoice', p_id, p_actor);
    end loop;
  end if;
  update acc_invoices set invoice_number = v_number, status = 'Posted', posted_at = now(), journal_entry_id = v_entry,
    version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('invoice', p_id, 'post', p_actor, jsonb_build_object('number', v_number, 'total', v_inv.total_amount, 'journal_entry_id', v_entry));
  return acc_invoice_doc(p_id);
end $$;

-- Full reversal = credit note: reversal journal (swapped sides), stock returned, original kept and linked.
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

create or replace function acc_delete_draft_invoice(p_id uuid, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_inv acc_invoices%rowtype;
begin
  select * into v_inv from acc_invoices where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_inv.status <> 'Draft' or v_inv.posted_at is not null then raise exception 'ACC:NOT_DRAFT'; end if;
  delete from acc_invoice_lines where invoice_id = p_id;
  delete from acc_invoices where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail) values ('invoice', p_id, 'delete_draft', p_actor, '{}'::jsonb);
  return jsonb_build_object('deleted', true, 'id', p_id);
end $$;

-- ------------------------------------------------------------------- bills
create or replace function acc_bill_doc(p_id uuid) returns jsonb language sql stable as $$
  select jsonb_build_object(
    'bill', to_jsonb(b),
    'lines', coalesce((select jsonb_agg(to_jsonb(l) order by l.sort_order) from acc_bill_lines l where l.bill_id = b.id), '[]'::jsonb))
  from acc_bills b where b.id = p_id
$$;

create or replace function acc_save_bill(p_payload jsonb, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_name text := nullif(trim(p_payload->>'vendor_name'), '');
  v_lines jsonb := p_payload->'lines';
  v_bill acc_bills%rowtype;
  v_line jsonb; v_i integer := 0; v_calc record; v_rate numeric; v_code uuid; v_desc text;
  v_default_rate numeric := coalesce((select vat_rate from acc_settings limit 1), 15);
  v_net numeric := 0; v_disc numeric := 0; v_tax numeric := 0; v_total numeric := 0;
  v_action text;
begin
  if v_name is null then raise exception 'ACC:VENDOR_REQUIRED'; end if;
  if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then raise exception 'ACC:NO_LINES'; end if;
  if nullif(p_payload->>'destination_type', '') = 'warehouse' and nullif(p_payload->>'destination_warehouse_id', '') is null then
    raise exception 'ACC:WAREHOUSE_REQUIRED';
  end if;

  if v_id is null then
    if v_key is not null then
      select * into v_bill from acc_bills where idempotency_key = v_key;
      if found then return acc_bill_doc(v_bill.id) || jsonb_build_object('replayed', true); end if;
    end if;
    insert into acc_bills (vendor_name, bill_date, status, idempotency_key, created_by, source, version)
    values (v_name, coalesce(nullif(p_payload->>'bill_date', '')::date, current_date), 'Draft', v_key, p_actor, 'native', 1)
    on conflict (idempotency_key) where idempotency_key is not null do nothing
    returning * into v_bill;
    if not found then
      select * into v_bill from acc_bills where idempotency_key = v_key;
      return acc_bill_doc(v_bill.id) || jsonb_build_object('replayed', true);
    end if;
    v_action := 'create';
  else
    select * into v_bill from acc_bills where id = v_id for update;
    if not found then raise exception 'ACC:NOT_FOUND'; end if;
    if v_bill.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
    if nullif(p_payload->>'expected_version', '') is null or (p_payload->>'expected_version')::integer <> v_bill.version then
      raise exception 'ACC:STALE_VERSION';
    end if;
    delete from acc_bill_lines where bill_id = v_id;
    v_action := 'update';
  end if;

  for v_line in select value from jsonb_array_elements(v_lines) loop
    v_i := v_i + 1;
    v_desc := nullif(trim(v_line->>'description'), '');
    if v_desc is null then raise exception 'ACC:LINE_DESCRIPTION_REQUIRED'; end if;
    v_code := nullif(v_line->>'tax_code_id', '')::uuid;
    if v_code is not null then
      select rate_pct into v_rate from acc_tax_codes where id = v_code and is_active;
      if not found then raise exception 'ACC:UNKNOWN_TAX_CODE'; end if;
    else
      v_rate := coalesce(nullif(v_line->>'tax_rate', '')::numeric, v_default_rate);
    end if;
    select * into v_calc from acc_compute_line(
      nullif(v_line->>'qty', '')::numeric, nullif(v_line->>'unit_price', '')::numeric,
      coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0), v_rate);
    insert into acc_bill_lines (bill_id, inv_product_id, inv_material_id, description, qty, unit_price, discount_pct, tax_rate, tax_code_id,
                                line_gross, line_discount, line_net, line_tax, line_total, sort_order)
    values (v_bill.id, nullif(v_line->>'inv_product_id', '')::uuid, nullif(v_line->>'inv_material_id', '')::uuid, v_desc,
            (v_line->>'qty')::numeric, (v_line->>'unit_price')::numeric,
            coalesce(nullif(v_line->>'discount_pct', '')::numeric, 0), v_rate, v_code,
            v_calc.gross, v_calc.discount, v_calc.net, v_calc.tax, v_calc.total, v_i);
    v_net := v_net + v_calc.net; v_disc := v_disc + v_calc.discount; v_tax := v_tax + v_calc.tax; v_total := v_total + v_calc.total;
  end loop;

  update acc_bills set
    vendor_name = v_name,
    vendor_email = nullif(trim(p_payload->>'vendor_email'), ''),
    vendor_address = nullif(trim(p_payload->>'vendor_address'), ''),
    vendor_vat_number = nullif(trim(p_payload->>'vendor_vat_number'), ''),
    bill_date = coalesce(nullif(p_payload->>'bill_date', '')::date, bill_date),
    due_date = nullif(p_payload->>'due_date', '')::date,
    currency = coalesce(nullif(trim(p_payload->>'currency'), ''), 'SAR'),
    notes = nullif(trim(p_payload->>'notes'), ''),
    project_id = nullif(p_payload->>'project_id', '')::uuid,
    destination_type = nullif(p_payload->>'destination_type', ''),
    destination_warehouse_id = case when p_payload->>'destination_type' = 'warehouse' then nullif(p_payload->>'destination_warehouse_id', '')::uuid end,
    asset_category = nullif(p_payload->>'asset_category', ''),
    subtotal = v_net, discount_amount = v_disc, tax_amount = v_tax, total_amount = v_total,
    version = case when v_action = 'update' then version + 1 else version end,
    updated_at = now()
  where id = v_bill.id;

  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('bill', v_bill.id, v_action, p_actor, jsonb_build_object('lines', v_i, 'total', v_total));
  return acc_bill_doc(v_bill.id);
end $$;

-- Post: number + journal (Dr purchases, Dr input VAT / Cr payables) + stock receipt for product/material lines
-- when the destination is a warehouse. Purchases go to the 'purchases' account (SmartLife: periodic inventory, purchases
-- account = cost of sales 30101001); the 'inventory' key is reserved for a perpetual-inventory decision.
create or replace function acc_post_bill(p_id uuid, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_bill acc_bills%rowtype; v_number text; v_entry uuid; v_line record;
begin
  select * into v_bill from acc_bills where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_bill.posted_at is not null and v_bill.status in ('Posted', 'Partially Paid', 'Paid') then
    return acc_bill_doc(p_id) || jsonb_build_object('replayed', true);
  end if;
  if v_bill.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if not coalesce((select native_bill_posting_enabled from acc_settings limit 1), false) then raise exception 'ACC:POSTING_DISABLED'; end if;
  if p_expected_version is null or p_expected_version <> v_bill.version then raise exception 'ACC:STALE_VERSION'; end if;
  if not exists (select 1 from acc_bill_lines where bill_id = p_id) or coalesce(v_bill.total_amount, 0) <= 0 then raise exception 'ACC:NOTHING_TO_POST'; end if;

  v_number := acc_next_document_number('bill', extract(year from v_bill.bill_date)::integer,
                coalesce(nullif((select bill_prefix from acc_settings limit 1), ''), 'BILL-'));
  v_entry := acc_post_journal(v_bill.bill_date, 'Purchase bill ' || v_number || ' — ' || v_bill.vendor_name, v_number, 'bill', p_id,
    jsonb_build_array(
      jsonb_build_object('key', 'purchases', 'debit', v_bill.subtotal, 'credit', 0, 'description', 'Net purchases'),
      jsonb_build_object('key', 'input_vat', 'debit', v_bill.tax_amount, 'credit', 0, 'description', 'Input VAT'),
      jsonb_build_object('key', 'payables', 'debit', 0, 'credit', v_bill.total_amount, 'description', v_bill.vendor_name)), p_actor);
  if v_bill.destination_type = 'warehouse' and v_bill.destination_warehouse_id is not null then
    for v_line in select inv_product_id, inv_material_id, sum(qty) qty, round(sum(line_net) / nullif(sum(qty), 0), 4) unit_cost
                  from acc_bill_lines where bill_id = p_id and (inv_product_id is not null or inv_material_id is not null)
                  group by inv_product_id, inv_material_id loop
      perform acc_stock_move(v_bill.destination_warehouse_id, v_line.inv_product_id, v_line.inv_material_id, v_line.qty, v_line.unit_cost,
                             'receipt', v_number, 'acc_bill', p_id, p_actor);
    end loop;
  end if;
  update acc_bills set bill_number = v_number, status = 'Posted', posted_at = now(), journal_entry_id = v_entry,
    version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('bill', p_id, 'post', p_actor, jsonb_build_object('number', v_number, 'total', v_bill.total_amount, 'journal_entry_id', v_entry));
  return acc_bill_doc(p_id);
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

create or replace function acc_delete_draft_bill(p_id uuid, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_bill acc_bills%rowtype;
begin
  select * into v_bill from acc_bills where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_bill.status <> 'Draft' or v_bill.posted_at is not null then raise exception 'ACC:NOT_DRAFT'; end if;
  delete from acc_bill_lines where bill_id = p_id;
  delete from acc_bills where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail) values ('bill', p_id, 'delete_draft', p_actor, '{}'::jsonb);
  return jsonb_build_object('deleted', true, 'id', p_id);
end $$;

-- ---------------------------------------------------------------- payments
-- p_payload: {doc_type:'invoice'|'bill', doc_id, amount, payment_date, account_key:'cash'|'bank', reference, idempotency_key, bank_account_id}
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
    select status, total_amount, customer_name, invoice_number into v_status, v_total, v_party, v_docno from acc_invoices where id = v_doc for update;
  else
    select status, total_amount, vendor_name, bill_number into v_status, v_total, v_party, v_docno from acc_bills where id = v_doc for update;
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

create or replace function acc_reverse_payment(p_payment uuid, p_reason text, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_pay acc_payments%rowtype; v_type text; v_doc uuid; v_entry uuid;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_pay from acc_payments where id = p_payment for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_pay.reversed_at is not null then return jsonb_build_object('payment', to_jsonb(v_pay), 'replayed', true); end if;
  if v_pay.journal_entry_id is null then raise exception 'ACC:NOT_REVERSIBLE'; end if;
  v_type := case when v_pay.invoice_id is not null then 'invoice' else 'bill' end;
  v_doc := coalesce(v_pay.invoice_id, v_pay.bill_id);
  if v_type = 'invoice' then perform 1 from acc_invoices where id = v_doc for update; else perform 1 from acc_bills where id = v_doc for update; end if;
  v_entry := acc_post_journal(current_date, 'Reversal of ' || v_pay.payment_number, v_pay.payment_number, 'payment_reversal', v_pay.id,
    case when v_type = 'invoice' then jsonb_build_array(
        jsonb_build_object('key', v_pay.account_key, 'debit', 0, 'credit', v_pay.amount, 'description', v_pay.party_name),
        jsonb_build_object('key', 'receivables', 'debit', v_pay.amount, 'credit', 0, 'description', 'Receipt reversed'))
      else jsonb_build_array(
        jsonb_build_object('key', 'payables', 'debit', 0, 'credit', v_pay.amount, 'description', 'Payment reversed'),
        jsonb_build_object('key', v_pay.account_key, 'debit', v_pay.amount, 'credit', 0, 'description', v_pay.party_name)) end,
    p_actor, v_pay.journal_entry_id);
  update acc_payments set reversed_at = now(), reversal_reason = trim(p_reason), reversal_entry_id = v_entry, updated_at = now()
    where id = p_payment returning * into v_pay;
  perform acc_refresh_document_status(v_type, v_doc);
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('payment', p_payment, 'reverse', p_actor, jsonb_build_object('reason', trim(p_reason), 'journal_entry_id', v_entry));
  return jsonb_build_object('payment', to_jsonb(v_pay));
end $$;

-- Only the server (service role) may call these; they must not be reachable through the public API roles.
do $$
declare r text; f text;
begin
  foreach f in array array[
    'acc_save_invoice(jsonb,uuid)', 'acc_post_invoice(uuid,integer,uuid)', 'acc_reverse_invoice(uuid,text,integer,uuid)', 'acc_delete_draft_invoice(uuid,uuid)',
    'acc_save_bill(jsonb,uuid)', 'acc_post_bill(uuid,integer,uuid)', 'acc_reverse_bill(uuid,text,integer,uuid)', 'acc_delete_draft_bill(uuid,uuid)',
    'acc_record_payment(jsonb,uuid)', 'acc_reverse_payment(uuid,text,uuid)',
    'acc_post_journal(date,text,text,text,uuid,jsonb,uuid,uuid)', 'acc_stock_move(uuid,uuid,uuid,numeric,numeric,text,text,text,uuid,uuid)',
    'acc_refresh_document_status(text,uuid)', 'acc_next_document_number(text,integer,text)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

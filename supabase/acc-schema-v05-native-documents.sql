-- ACCOUNTING v05: native (Alfarooque-owned) sales invoices and purchase bills.
-- ADDITIVE ONLY. Does not touch SmartLife-imported data (erp_financial_source_records / crm_record_mappings).
-- Adds: document state machine, gap-free numbering assigned at ISSUE, atomic save/issue/cancel/delete-draft
-- functions, idempotency keys, optimistic versioning, audit log. Journal posting, stock movement and ZATCA
-- Phase 2 are intentionally NOT done here (gated, see docs/accounting-native-migration.md).
--
-- Rollback (safe while no native documents exist; otherwise export them first):
--   drop function acc_save_invoice, acc_issue_invoice, acc_cancel_invoice, acc_delete_draft_invoice, acc_invoice_doc,
--                 acc_save_bill, acc_issue_bill, acc_cancel_bill, acc_delete_draft_bill, acc_bill_doc,
--                 acc_compute_line, acc_next_document_number;
--   drop table acc_document_audit, acc_document_sequences;
--   (added columns are nullable/defaulted and can stay.)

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
  add column if not exists issued_at timestamptz,
  add column if not exists cancelled_at timestamptz,
  add column if not exists cancel_reason text,
  add column if not exists discount_amount numeric not null default 0,
  add column if not exists warehouse_id uuid,
  add column if not exists customer_vat_number text;

alter table acc_bills
  add column if not exists source text not null default 'native',
  add column if not exists idempotency_key text,
  add column if not exists version integer not null default 1,
  add column if not exists issued_at timestamptz,
  add column if not exists cancelled_at timestamptz,
  add column if not exists cancel_reason text,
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

-- Gates. Both default to OFF/NULL, so nothing native counts or issues until an admin decides.
--   native_invoice_issuing_enabled: native SALES invoices cannot be issued while ZATCA Phase 2 (clearance/reporting) is not
--                                   implemented in this app. Drafts are always allowed. Bills are not gated.
--   cutover_date: native documents dated on/after it are counted in totals once the business approves the cutover.
alter table acc_settings
  add column if not exists native_invoice_issuing_enabled boolean not null default false,
  add column if not exists cutover_date date;

create unique index if not exists acc_invoices_idempotency_uk on acc_invoices (idempotency_key) where idempotency_key is not null;
create unique index if not exists acc_bills_idempotency_uk on acc_bills (idempotency_key) where idempotency_key is not null;

create table if not exists acc_document_sequences (
  doc_type text not null,
  seq_year integer not null,
  last_no bigint not null default 0,
  primary key (doc_type, seq_year)
);

create table if not exists acc_document_audit (
  id bigint generated always as identity primary key,
  doc_type text not null check (doc_type in ('invoice', 'bill')),
  doc_id uuid not null,
  action text not null,
  actor uuid,
  detail jsonb not null default '{}'::jsonb,
  at timestamptz not null default now()
);
create index if not exists acc_document_audit_doc_idx on acc_document_audit (doc_type, doc_id, at);

alter table acc_document_sequences enable row level security;
alter table acc_document_audit enable row level security;

-- Gap-free: the counter update shares the issuing transaction, so a rollback also rolls the number back.
create or replace function acc_next_document_number(p_type text, p_year integer, p_prefix text)
returns text language plpgsql as $$
declare n bigint;
begin
  insert into acc_document_sequences (doc_type, seq_year, last_no) values (p_type, p_year, 1)
  on conflict (doc_type, seq_year) do update set last_no = acc_document_sequences.last_no + 1
  returning last_no into n;
  -- Number = PREFIX-YEAR-00001. A configured prefix without a trailing separator ("INV") gets a dash.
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

-- ---------------------------------------------------------------- invoices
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

create or replace function acc_issue_invoice(p_id uuid, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_inv acc_invoices%rowtype; v_prefix text; v_number text;
begin
  select * into v_inv from acc_invoices where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  -- Double-click / retry: an already issued document is returned, never issued twice.
  if v_inv.issued_at is not null and v_inv.status in ('Sent', 'Paid', 'Partially Paid', 'Overdue') then
    return acc_invoice_doc(p_id) || jsonb_build_object('replayed', true);
  end if;
  if v_inv.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if not coalesce((select native_invoice_issuing_enabled from acc_settings limit 1), false) then raise exception 'ACC:ISSUING_DISABLED'; end if;
  if p_expected_version is null or p_expected_version <> v_inv.version then raise exception 'ACC:STALE_VERSION'; end if;
  if not exists (select 1 from acc_invoice_lines where invoice_id = p_id) or coalesce(v_inv.total_amount, 0) <= 0 then
    raise exception 'ACC:NOTHING_TO_ISSUE';
  end if;
  v_prefix := coalesce(nullif((select invoice_prefix from acc_settings limit 1), ''), 'INV-');
  v_number := acc_next_document_number('invoice', extract(year from v_inv.invoice_date)::integer, v_prefix);
  update acc_invoices set invoice_number = v_number, status = 'Sent', issued_at = now(), version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('invoice', p_id, 'issue', p_actor, jsonb_build_object('number', v_number, 'total', v_inv.total_amount));
  return acc_invoice_doc(p_id);
end $$;

create or replace function acc_cancel_invoice(p_id uuid, p_reason text, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_inv acc_invoices%rowtype;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_inv from acc_invoices where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_inv.status = 'Cancelled' then return acc_invoice_doc(p_id) || jsonb_build_object('replayed', true); end if;
  if v_inv.status <> 'Sent' or v_inv.issued_at is null then raise exception 'ACC:NOT_CANCELLABLE'; end if;
  if p_expected_version is null or p_expected_version <> v_inv.version then raise exception 'ACC:STALE_VERSION'; end if;
  if exists (select 1 from acc_payment_allocations where invoice_id = p_id and amount <> 0)
     or exists (select 1 from acc_payments where invoice_id = p_id) then
    raise exception 'ACC:HAS_PAYMENTS';
  end if;
  update acc_invoices set status = 'Cancelled', cancelled_at = now(), cancel_reason = trim(p_reason), version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('invoice', p_id, 'cancel', p_actor, jsonb_build_object('reason', trim(p_reason), 'number', v_inv.invoice_number));
  return acc_invoice_doc(p_id);
end $$;

create or replace function acc_delete_draft_invoice(p_id uuid, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_inv acc_invoices%rowtype;
begin
  select * into v_inv from acc_invoices where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_inv.status <> 'Draft' or v_inv.issued_at is not null then raise exception 'ACC:NOT_DRAFT'; end if;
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
    destination_warehouse_id = nullif(p_payload->>'destination_warehouse_id', '')::uuid,
    asset_category = nullif(p_payload->>'asset_category', ''),
    subtotal = v_net, discount_amount = v_disc, tax_amount = v_tax, total_amount = v_total,
    version = case when v_action = 'update' then version + 1 else version end,
    updated_at = now()
  where id = v_bill.id;

  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('bill', v_bill.id, v_action, p_actor, jsonb_build_object('lines', v_i, 'total', v_total));
  return acc_bill_doc(v_bill.id);
end $$;

create or replace function acc_issue_bill(p_id uuid, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_bill acc_bills%rowtype; v_prefix text; v_number text;
begin
  select * into v_bill from acc_bills where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_bill.issued_at is not null and v_bill.status in ('Unpaid', 'Paid', 'Partially Paid', 'Overdue') then
    return acc_bill_doc(p_id) || jsonb_build_object('replayed', true);
  end if;
  if v_bill.status <> 'Draft' then raise exception 'ACC:NOT_DRAFT'; end if;
  if p_expected_version is null or p_expected_version <> v_bill.version then raise exception 'ACC:STALE_VERSION'; end if;
  if not exists (select 1 from acc_bill_lines where bill_id = p_id) or coalesce(v_bill.total_amount, 0) <= 0 then
    raise exception 'ACC:NOTHING_TO_ISSUE';
  end if;
  v_prefix := coalesce(nullif((select bill_prefix from acc_settings limit 1), ''), 'BILL-');
  v_number := acc_next_document_number('bill', extract(year from v_bill.bill_date)::integer, v_prefix);
  update acc_bills set bill_number = v_number, status = 'Unpaid', issued_at = now(), version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('bill', p_id, 'issue', p_actor, jsonb_build_object('number', v_number, 'total', v_bill.total_amount));
  return acc_bill_doc(p_id);
end $$;

create or replace function acc_cancel_bill(p_id uuid, p_reason text, p_expected_version integer, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_bill acc_bills%rowtype;
begin
  if nullif(trim(p_reason), '') is null then raise exception 'ACC:REASON_REQUIRED'; end if;
  select * into v_bill from acc_bills where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_bill.status = 'Cancelled' then return acc_bill_doc(p_id) || jsonb_build_object('replayed', true); end if;
  if v_bill.status <> 'Unpaid' or v_bill.issued_at is null then raise exception 'ACC:NOT_CANCELLABLE'; end if;
  if p_expected_version is null or p_expected_version <> v_bill.version then raise exception 'ACC:STALE_VERSION'; end if;
  if exists (select 1 from acc_payment_allocations where bill_id = p_id and amount <> 0)
     or exists (select 1 from acc_payments where bill_id = p_id) then
    raise exception 'ACC:HAS_PAYMENTS';
  end if;
  update acc_bills set status = 'Cancelled', cancelled_at = now(), cancel_reason = trim(p_reason), version = version + 1, updated_at = now() where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('bill', p_id, 'cancel', p_actor, jsonb_build_object('reason', trim(p_reason), 'number', v_bill.bill_number));
  return acc_bill_doc(p_id);
end $$;

create or replace function acc_delete_draft_bill(p_id uuid, p_actor uuid default null) returns jsonb
language plpgsql as $$
declare v_bill acc_bills%rowtype;
begin
  select * into v_bill from acc_bills where id = p_id for update;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_bill.status <> 'Draft' or v_bill.issued_at is not null then raise exception 'ACC:NOT_DRAFT'; end if;
  delete from acc_bill_lines where bill_id = p_id;
  delete from acc_bills where id = p_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail) values ('bill', p_id, 'delete_draft', p_actor, '{}'::jsonb);
  return jsonb_build_object('deleted', true, 'id', p_id);
end $$;

-- Only the server (service role) may call these; they must not be reachable through the public API roles.
do $$
declare r text; f text;
begin
  foreach f in array array[
    'acc_save_invoice(jsonb,uuid)', 'acc_issue_invoice(uuid,integer,uuid)', 'acc_cancel_invoice(uuid,text,integer,uuid)', 'acc_delete_draft_invoice(uuid,uuid)',
    'acc_save_bill(jsonb,uuid)', 'acc_issue_bill(uuid,integer,uuid)', 'acc_cancel_bill(uuid,text,integer,uuid)', 'acc_delete_draft_bill(uuid,uuid)'] loop
    execute format('revoke all on function %s from public', f);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function %s from %I', f, r); end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then execute format('grant execute on function %s to service_role', f); end if;
  end loop;
end $$;

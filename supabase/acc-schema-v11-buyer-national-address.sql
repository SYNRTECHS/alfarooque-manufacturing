-- acc-schema-v11-buyer-national-address.sql
-- Structured buyer (customer) address on native sales invoices, for ZATCA standard (B2B) invoices and their notes.
-- The official ZATCA SDK (238-R3.4.9) reports BR-KSA-63 / BR-KSA-67 / BR-KSA-10 when the buyer street, building
-- number, district, city and postal code are not separate fields. The free-text customer_address column is kept
-- unchanged for printing and for imported records.
-- Additive only. Depends on v05 (acc_invoices native columns, acc_compute_line, acc_invoice_doc).
-- acc_save_invoice is re-created from its v05 body with the eight address fields added; nothing else changes.

alter table acc_invoices
  add column if not exists customer_street text,
  add column if not exists customer_additional_street text,
  add column if not exists customer_building_number text,
  add column if not exists customer_plot_identification text,
  add column if not exists customer_district text,
  add column if not exists customer_city text,
  add column if not exists customer_postal_code text,
  add column if not exists customer_country_code text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'acc_invoices_customer_building_number_chk') then
    alter table acc_invoices add constraint acc_invoices_customer_building_number_chk
      check (customer_building_number is null or coalesce(customer_country_code, 'SA') <> 'SA' or customer_building_number ~ '^[0-9]{4}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_invoices_customer_postal_code_chk') then
    alter table acc_invoices add constraint acc_invoices_customer_postal_code_chk
      check (customer_postal_code is null or coalesce(customer_country_code, 'SA') <> 'SA' or customer_postal_code ~ '^[0-9]{5}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_invoices_customer_plot_identification_chk') then
    alter table acc_invoices add constraint acc_invoices_customer_plot_identification_chk
      check (customer_plot_identification is null or customer_plot_identification ~ '^[0-9]{4}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_invoices_customer_country_code_chk') then
    alter table acc_invoices add constraint acc_invoices_customer_country_code_chk
      check (customer_country_code is null or customer_country_code ~ '^[A-Z]{2}$');
  end if;
end $$;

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
    customer_street = nullif(trim(p_payload->>'customer_street'), ''),
    customer_additional_street = nullif(trim(p_payload->>'customer_additional_street'), ''),
    customer_building_number = nullif(trim(p_payload->>'customer_building_number'), ''),
    customer_plot_identification = nullif(trim(p_payload->>'customer_plot_identification'), ''),
    customer_district = nullif(trim(p_payload->>'customer_district'), ''),
    customer_city = nullif(trim(p_payload->>'customer_city'), ''),
    customer_postal_code = nullif(trim(p_payload->>'customer_postal_code'), ''),
    customer_country_code = coalesce(nullif(upper(trim(p_payload->>'customer_country_code')), ''), 'SA'),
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

-- CREATE OR REPLACE keeps v05's privileges; re-assert them (service_role only), as v05 does.
do $$ declare r text; begin
  revoke all on function acc_save_invoice(jsonb, uuid) from public;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then execute format('revoke all on function acc_save_invoice(jsonb, uuid) from %I', r); end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant execute on function acc_save_invoice(jsonb, uuid) to service_role; end if;
end $$;

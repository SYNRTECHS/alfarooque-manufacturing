-- acc-schema-v09: notes on posted documents, and the seller's structured national address (ZATCA Phase 2).
-- Additive only. Applies after v05-v08. Not applied to the shared Supabase project until the release decision.
--
-- 1. acc_update_document_notes: SmartLife lets staff "Edit notes and attachments" on a completed sale. Notes carry no
--    accounting meaning, so a posted, paid or reversed native document may have its note changed; amounts, party, lines,
--    dates and status may not. Version-checked (a stale screen gets ACC:STALE_VERSION) and audited with old and new text.
-- 2. acc_settings seller_* columns: ZATCA Phase 2 needs the seller address as separate fields (BR-KSA-09, -37, -66).
--    The single free-text acc_settings.address is kept unchanged for printing. Nothing is filled in here: genuine values
--    must come from the company's national address record.
--
-- Rollback: drop function acc_update_document_notes(text,uuid,text,integer,uuid);
--           alter table acc_settings drop column seller_street, ... (the columns below).

alter table acc_settings
  add column if not exists seller_street text,
  add column if not exists seller_additional_street text,
  add column if not exists seller_building_number text,
  add column if not exists seller_plot_identification text,
  add column if not exists seller_district text,
  add column if not exists seller_city text,
  add column if not exists seller_postal_code text,
  add column if not exists seller_country_code text not null default 'SA',
  add column if not exists seller_address_updated_at timestamptz,
  add column if not exists seller_address_updated_by uuid;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'acc_settings_seller_building_number_chk') then
    alter table acc_settings add constraint acc_settings_seller_building_number_chk
      check (seller_building_number is null or seller_building_number ~ '^[0-9]{4}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_settings_seller_postal_code_chk') then
    alter table acc_settings add constraint acc_settings_seller_postal_code_chk
      check (seller_postal_code is null or seller_postal_code ~ '^[0-9]{5}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_settings_seller_plot_identification_chk') then
    alter table acc_settings add constraint acc_settings_seller_plot_identification_chk
      check (seller_plot_identification is null or seller_plot_identification ~ '^[0-9]{4}$');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'acc_settings_seller_country_code_chk') then
    alter table acc_settings add constraint acc_settings_seller_country_code_chk check (seller_country_code ~ '^[A-Z]{2}$');
  end if;
end $$;

create or replace function acc_update_document_notes(p_doc_type text, p_id uuid, p_notes text, p_expected_version integer, p_actor uuid default null)
returns jsonb language plpgsql as $$
declare v_old text; v_version integer; v_status text; v_notes text := nullif(left(trim(coalesce(p_notes, '')), 2000), '');
begin
  if p_doc_type = 'invoice' then
    select notes, version, status into v_old, v_version, v_status from acc_invoices where id = p_id for update;
  elsif p_doc_type = 'bill' then
    select notes, version, status into v_old, v_version, v_status from acc_bills where id = p_id for update;
  else
    raise exception 'ACC:NOT_FOUND';
  end if;
  if not found then raise exception 'ACC:NOT_FOUND'; end if;
  if v_status = 'Draft' then raise exception 'ACC:NOT_POSTED'; end if; -- drafts change their note through save
  if p_expected_version is null or p_expected_version <> v_version then raise exception 'ACC:STALE_VERSION'; end if;
  if coalesce(v_old, '') = coalesce(v_notes, '') then
    return jsonb_build_object('id', p_id, 'notes', v_old, 'version', v_version, 'unchanged', true);
  end if;
  if p_doc_type = 'invoice' then
    update acc_invoices set notes = v_notes, version = version + 1, updated_at = now() where id = p_id;
  else
    update acc_bills set notes = v_notes, version = version + 1, updated_at = now() where id = p_id;
  end if;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values (p_doc_type, p_id, 'edit_notes', p_actor, jsonb_build_object('from', v_old, 'to', v_notes));
  return jsonb_build_object('id', p_id, 'notes', v_notes, 'version', v_version + 1, 'unchanged', false);
end $$;

do $$
declare r text;
begin
  execute 'revoke all on function acc_update_document_notes(text,uuid,text,integer,uuid) from public';
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function acc_update_document_notes(text,uuid,text,integer,uuid) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    execute 'grant execute on function acc_update_document_notes(text,uuid,text,integer,uuid) to service_role';
  end if;
end $$;

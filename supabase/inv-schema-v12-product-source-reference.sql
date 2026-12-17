-- =============================================================================
-- AL FAROOQUE ERP — Inventory item master: tax rate and source reference
-- Version: inv-schema-v12-product-source-reference
-- Run AFTER inv-schema-v11-goods-receipt-items-fix.sql
--
-- STATUS: WRITTEN, NOT APPLIED (2026-12-14; amended 2026-12-17 before any
-- apply: source_snapshot column and the inv_import_preflight() function).
-- Additive only: six nullable columns, one partial unique index on
-- inv_products and one read-only function. No existing column,
-- row, constraint or policy is changed. inv_products has 0 rows in production
-- today, so the unique index cannot fail on existing data.
--
-- Why: the SmartLife item catalogue (3,311 items, a read-only stored copy) has
-- to become rows of the one editable item master, inv_products, before
-- SmartLife access ends. inv_products as defined in inv-schema-v01-initial.sql
-- cannot hold two things every SmartLife item carries:
--   * the tax rate and tax method of the item;
--   * a reference back to the SmartLife item, without which a second import
--     run would create every item a second time.
--
-- Used by apps/inventory/scripts/import-smartlife-products.js
-- (apps/inventory/lib/smartlifeProductImport.js). The Inventory application
-- itself does not read or write these columns and keeps working whether or
-- not this file has been applied (apps/inventory/lib/invTestkit.js tests the
-- application against v01..v11 only).
--
-- Quantities are deliberately NOT part of this: opening stock is entered as a
-- stock document after the accounting decision on the opening date and value.
-- =============================================================================

alter table inv_products
  add column if not exists tax_rate         numeric(6,3),
  add column if not exists tax_method       text,
  add column if not exists source_system    text,
  add column if not exists source_record_id text,
  add column if not exists source_synced_at timestamptz,
  add column if not exists source_snapshot  jsonb;

comment on column inv_products.tax_rate         is 'VAT rate of the item in percent (15 = 15%). Null = not set.';
comment on column inv_products.tax_method       is 'Tax method as the source system states it (inclusive / exclusive). Null = not set.';
comment on column inv_products.source_system    is 'Where the row was imported from (smartlife). Null = created in Inventory.';
comment on column inv_products.source_record_id is 'Id of the item in the source system. With source_system: one row per source item.';
comment on column inv_products.source_synced_at is 'Last time the import wrote this row.';
comment on column inv_products.source_snapshot  is 'The values the import last wrote (one key per compared column). A field whose current value differs from it was edited in Inventory and is not overwritten by a later import.';

-- One Inventory product per source item: a second import run updates, never duplicates.
create unique index if not exists idx_inv_products_source
  on inv_products (source_system, source_record_id)
  where source_system is not null and source_record_id is not null;

-- Read-only check the import script runs before its first write: every column
-- above and the unique index must exist. Service role only (the grant sweep in
-- inv-schema-v13-stock-transactions.sql covers every inv_ function; the two
-- statements below close it on their own if v13 is not applied yet).
create or replace function inv_import_preflight() returns jsonb
language sql stable set search_path = public as $$
  select jsonb_build_object(
    'columns', coalesce((select jsonb_agg(column_name::text order by column_name) from information_schema.columns
                         where table_schema = 'public' and table_name = 'inv_products'
                           and column_name in ('tax_rate', 'tax_method', 'source_system', 'source_record_id', 'source_synced_at', 'source_snapshot')), '[]'::jsonb),
    -- The index itself, not just its name: unique, valid and ready, on exactly (source_system, source_record_id) in
    -- that order, no expression, with the partial predicate above (a same-named index on another key must fail).
    'source_unique_index', exists (
      select 1
      from pg_index i
      join pg_class ic on ic.oid = i.indexrelid
      join pg_class t on t.oid = i.indrelid
      join pg_namespace n on n.oid = t.relnamespace
      where n.nspname = 'public' and t.relname = 'inv_products' and ic.relname = 'idx_inv_products_source'
        and i.indisunique and i.indisvalid and i.indisready and i.indexprs is null
        and i.indnatts = 2 and i.indnkeyatts = 2
        and i.indkey[0] = (select attnum from pg_attribute where attrelid = t.oid and attname = 'source_system' and not attisdropped)
        and i.indkey[1] = (select attnum from pg_attribute where attrelid = t.oid and attname = 'source_record_id' and not attisdropped)
        and pg_get_expr(i.indpred, i.indrelid) = '((source_system IS NOT NULL) AND (source_record_id IS NOT NULL))'));
$$;
revoke all on function inv_import_preflight() from public;
do $grant$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on function inv_import_preflight() from anon; end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on function inv_import_preflight() from authenticated; end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then grant execute on function inv_import_preflight() to service_role; end if;
end $grant$;

-- Row Level Security intentionally unchanged (not enabled on inv_* tables;
-- service-role key used server-side only, see inv-schema-v01-initial.sql).

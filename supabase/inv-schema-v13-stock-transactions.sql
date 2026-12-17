-- =============================================================================
-- AL FAROOQUE ERP — Inventory stock documents as database transactions
-- Version: inv-schema-v13-stock-transactions
-- Run AFTER inv-schema-v12-product-source-reference.sql
--
-- STATUS: WRITTEN, NOT APPLIED (2026-12-17). Additive only: new columns,
-- indexes, two new tables, check constraints and functions. No existing
-- column, row, function or policy is changed or dropped. inv_stock,
-- inv_stock_movements, inv_warehouses, inv_purchase_orders and
-- inv_goods_receipts had 0 rows in production on 2026-12-17, so none of the
-- new unique indexes or check constraints can fail on existing data. Every
-- constraint is added with a plain (validated) ALTER TABLE ... ADD CONSTRAINT
-- for that reason; on a table that already holds rows, re-check before
-- applying (see "Constraints" below).
--
-- Why: the Inventory app moved stock through the Supabase client, one
-- statement at a time. The client cannot open a transaction, so
--   * a stock row could be updated while its movement row or the denormalised
--     total failed, leaving the ledger inconsistent;
--   * two requests at the same moment read the same quantity and both wrote
--     their own result (lost update), for stock and for reservations;
--   * a transfer could leave the source warehouse and never reach the
--     destination;
--   * a receipt could be posted for only some of its lines, and deleting it
--     later took out lines that had never been added;
--   * deleting a receipt twice (retry, double click) took its stock out twice;
--   * a retried POST (network timeout, double click) created the document and
--     moved its stock a second time;
--   * an adjustment out, a goods issue or a receipt deletion could take stock
--     that was reserved;
--   * a reservation was marked fulfilled before its stock was taken out;
--   * a purchase order edit deleted the old lines before the new ones were
--     known to save, and its received quantities / status were updated after
--     the receipt, outside any transaction.
--
-- Each function below is one transaction (PostgREST runs every RPC call in
-- its own transaction). Stock rows are locked with SELECT ... FOR UPDATE in a
-- stable order (item id, then warehouse id) so two documents touching the same
-- items cannot deadlock. A refusal raises an exception whose message is
-- 'INV:<CODE>' (optionally with a JSON detail); the application maps the code
-- to a 400/404/409 answer and never shows the database text.
--
-- Idempotency: the documents that create stock movements carry a nullable
-- idempotency_key with a partial unique index. Calling a post function again
-- with the same key returns the original document with replayed = true and
-- moves nothing. A key of a deleted goods receipt is kept in
-- inv_deleted_document_keys so a late retry cannot post the receipt again.
--
-- Compatibility: acc_stock_move (supabase/acc-schema-v05-native-documents.sql)
-- writes the same tables and columns and keeps working: it never writes a
-- negative quantity (it raises ACC:INSUFFICIENT_STOCK first), its movement
-- quantity is abs(change) of a non-zero change, and it never changes
-- qty_reserved. acc-schema-v27-stock-move-locks.sql (run right after this file)
-- makes acc_stock_move take the item lock first (see inv_item_lock), refuse
-- stock that Inventory has reserved (ACC:STOCK_RESERVED), and adds the table
-- rule qty_reserved <= qty_on_hand.
--
-- Used by apps/inventory/lib/stockDocuments.js and lib/purchasing.js.
-- Tested by apps/inventory/lib/stockTransactions.db.test.js (PGlite).
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Idempotency keys on the documents
-- ---------------------------------------------------------------------------
alter table inv_goods_receipts     add column if not exists idempotency_key text;
alter table inv_goods_issues       add column if not exists idempotency_key text;
alter table inv_stock_transfers    add column if not exists idempotency_key text;
alter table inv_stock_reservations add column if not exists idempotency_key text;
alter table inv_purchase_orders    add column if not exists idempotency_key text;

create unique index if not exists inv_goods_receipts_idempotency_uk     on inv_goods_receipts (idempotency_key)     where idempotency_key is not null;
create unique index if not exists inv_goods_issues_idempotency_uk       on inv_goods_issues (idempotency_key)       where idempotency_key is not null;
create unique index if not exists inv_stock_transfers_idempotency_uk    on inv_stock_transfers (idempotency_key)    where idempotency_key is not null;
create unique index if not exists inv_stock_reservations_idempotency_uk on inv_stock_reservations (idempotency_key) where idempotency_key is not null;
create unique index if not exists inv_purchase_orders_idempotency_uk    on inv_purchase_orders (idempotency_key)    where idempotency_key is not null;

-- Fingerprint of the request a key was first used with (md5 of the normalised payload and the acting user). The same
-- key with a different payload or from another user is refused (INV:KEY_REUSED) instead of answering with the first
-- document as if it were the new one.
alter table inv_goods_receipts     add column if not exists request_hash text;
alter table inv_goods_issues       add column if not exists request_hash text;
alter table inv_stock_transfers    add column if not exists request_hash text;
alter table inv_stock_reservations add column if not exists request_hash text;
alter table inv_purchase_orders    add column if not exists request_hash text;

-- ---------------------------------------------------------------------------
-- inv_stock_adjustments: a quantity adjustment is a document of its own, so it
-- has an id for its movement to point at and a key for a retried request.
-- ---------------------------------------------------------------------------
create table if not exists inv_stock_adjustments (
  id              uuid primary key default gen_random_uuid(),
  idempotency_key text,
  request_hash    text,
  warehouse_id    uuid not null references inv_warehouses(id) on delete restrict,
  location_id     uuid references inv_locations(id),
  product_id      uuid references inv_products(id),
  material_id     uuid references inv_materials(id),
  qty_change      numeric(14,4) not null,
  unit_cost       numeric(14,4),
  reference       text,
  notes           text,
  created_by      uuid references platform_users(id),
  created_at      timestamptz not null default now(),
  constraint inv_adj_one_item check ((product_id is not null and material_id is null) or (product_id is null and material_id is not null)),
  constraint inv_adj_qty_not_zero check (qty_change <> 0)
);
create unique index if not exists inv_stock_adjustments_idempotency_uk on inv_stock_adjustments (idempotency_key) where idempotency_key is not null;
create index if not exists idx_inv_adjustments_created on inv_stock_adjustments (created_at desc);

-- Keys of deleted goods receipts: a retry of the original POST after the
-- receipt was deleted is refused instead of posting the receipt again.
create table if not exists inv_deleted_document_keys (
  document_type   text not null,
  idempotency_key text not null,
  document_id     uuid not null,
  deleted_by      uuid references platform_users(id),
  deleted_at      timestamptz not null default now(),
  primary key (document_type, idempotency_key)
);

-- The two new tables are reached only through the functions below (service
-- role). Row level security without policies keeps them closed to the public
-- API keys; the existing inv_* tables are unchanged.
alter table inv_stock_adjustments     enable row level security;
alter table inv_deleted_document_keys enable row level security;

-- ---------------------------------------------------------------------------
-- Constraints (all tables involved were empty in production on 2026-12-17)
-- ---------------------------------------------------------------------------
do $constraints$
begin
  if not exists (select 1 from pg_constraint where conname = 'inv_stock_on_hand_not_negative' and conrelid = 'public.inv_stock'::regclass) then
    alter table inv_stock add constraint inv_stock_on_hand_not_negative check (qty_on_hand >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_stock_reserved_not_negative' and conrelid = 'public.inv_stock'::regclass) then
    alter table inv_stock add constraint inv_stock_reserved_not_negative check (qty_reserved >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_movement_qty_positive' and conrelid = 'public.inv_stock_movements'::regclass) then
    alter table inv_stock_movements add constraint inv_movement_qty_positive check (qty > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_gr_item_qty_positive' and conrelid = 'public.inv_goods_receipt_items'::regclass) then
    alter table inv_goods_receipt_items add constraint inv_gr_item_qty_positive check (qty_received > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_gi_item_qty_positive' and conrelid = 'public.inv_goods_issue_items'::regclass) then
    alter table inv_goods_issue_items add constraint inv_gi_item_qty_positive check (qty_issued > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_transfer_item_qty_positive' and conrelid = 'public.inv_stock_transfer_items'::regclass) then
    alter table inv_stock_transfer_items add constraint inv_transfer_item_qty_positive check (qty > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_resv_qty_positive' and conrelid = 'public.inv_stock_reservations'::regclass) then
    alter table inv_stock_reservations add constraint inv_resv_qty_positive check (qty > 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_po_item_qty_valid' and conrelid = 'public.inv_purchase_order_items'::regclass) then
    alter table inv_purchase_order_items add constraint inv_po_item_qty_valid check (qty_ordered > 0 and qty_received >= 0 and unit_cost >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'inv_po_item_not_over_received' and conrelid = 'public.inv_purchase_order_items'::regclass) then
    alter table inv_purchase_order_items add constraint inv_po_item_not_over_received check (qty_received <= qty_ordered);
  end if;
end
$constraints$;
-- qty_reserved <= qty_on_hand is added by acc-schema-v27 once acc_stock_move enforces it too (see "Compatibility").
-- The Inventory functions enforce it on every change that lowers availability.

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
create or replace function inv_raise(p_code text, p_detail jsonb default null) returns void
language plpgsql set search_path = public as $$
begin
  if p_detail is null then
    raise exception using message = 'INV:' || p_code;
  end if;
  raise exception using message = 'INV:' || p_code, detail = p_detail::text;
end $$;

create or replace function inv_item_name(p_product uuid, p_material uuid) returns text
language sql stable set search_path = public as $$
  select coalesce((select name from inv_products where id = p_product), (select name from inv_materials where id = p_material));
$$;

create or replace function inv_check_warehouse(p_id uuid) returns void
language plpgsql set search_path = public as $$
declare v_active boolean;
begin
  if p_id is null then perform inv_raise('WAREHOUSE_REQUIRED'); end if;
  select is_active into v_active from inv_warehouses where id = p_id;
  if not found then perform inv_raise('WAREHOUSE_NOT_FOUND'); end if;
  if v_active is false then perform inv_raise('WAREHOUSE_INACTIVE'); end if;
end $$;

create or replace function inv_check_item(p_product uuid, p_material uuid) returns void
language plpgsql set search_path = public as $$
begin
  if (p_product is null) = (p_material is null) then perform inv_raise('ITEM_REQUIRED'); end if;
  if p_product is not null and not exists (select 1 from inv_products where id = p_product) then perform inv_raise('ITEM_NOT_FOUND'); end if;
  if p_material is not null and not exists (select 1 from inv_materials where id = p_material) then perform inv_raise('ITEM_NOT_FOUND'); end if;
end $$;

create or replace function inv_check_location(p_location uuid, p_warehouse uuid) returns void
language plpgsql set search_path = public as $$
begin
  if p_location is not null and not exists (select 1 from inv_locations where id = p_location and warehouse_id = p_warehouse) then
    perform inv_raise('LOCATION_NOT_FOUND');
  end if;
end $$;

-- Serialises every request that carries the same idempotency key for one document type (posting, a retry, and the
-- deletion of a goods receipt). Taken first, before any row is read, so the replay check that follows sees what the
-- other transaction committed (read committed: each statement takes a new snapshot).
create or replace function inv_key_lock(p_doc text, p_key text) returns void
language plpgsql set search_path = public as $$
begin
  if p_key is not null then perform pg_advisory_xact_lock(hashtextextended('inv:' || p_doc || ':' || p_key, 0)); end if;
end $$;

-- A replay must come from the same request: same key, different payload is refused.
create or replace function inv_check_replay(p_stored text, p_hash text) returns void
language plpgsql set search_path = public as $$
begin
  if p_stored is distinct from p_hash then perform inv_raise('KEY_REUSED'); end if;
end $$;

-- Locks the item row (product or material) before any of its stock rows. Every stock change, here and in
-- acc_stock_move (acc-schema-v27), takes this lock first, so the denormalised total on the item is computed by one
-- transaction at a time and always equals the sum over its warehouses. FOR NO KEY UPDATE does not block inserts that
-- reference the item (movements, stock rows, document lines).
create or replace function inv_item_lock(p_product uuid, p_material uuid) returns void
language plpgsql set search_path = public as $$
begin
  if p_product is not null then
    perform 1 from inv_products where id = p_product for no key update;
  elsif p_material is not null then
    perform 1 from inv_materials where id = p_material for no key update;
  end if;
end $$;

-- Locks the inv_stock row of one item in one warehouse, creating it (0 on hand) when there is none. A row created
-- here by a document that then fails is rolled back with that document.
create or replace function inv_stock_lock(p_warehouse uuid, p_product uuid, p_material uuid, p_location uuid default null)
returns inv_stock language plpgsql set search_path = public as $$
declare v inv_stock%rowtype;
begin
  if p_product is not null then
    select * into v from inv_stock where product_id = p_product and warehouse_id = p_warehouse for update;
  else
    select * into v from inv_stock where material_id = p_material and warehouse_id = p_warehouse for update;
  end if;
  if found then return v; end if;
  insert into inv_stock (product_id, material_id, warehouse_id, location_id, qty_on_hand, qty_reserved, avg_cost, updated_at)
  values (p_product, case when p_product is null then p_material end, p_warehouse, p_location, 0, 0, 0, now())
  on conflict do nothing;                                  -- a concurrent document created it first: use that row
  if p_product is not null then
    select * into v from inv_stock where product_id = p_product and warehouse_id = p_warehouse for update;
  else
    select * into v from inv_stock where material_id = p_material and warehouse_id = p_warehouse for update;
  end if;
  return v;
end $$;

-- The one internal stock mover. Same tables, columns and cost rule as acc_stock_move:
--   on hand per warehouse in inv_stock, one movement row per quantity change, the denormalised total on
--   inv_products / inv_materials, avg_cost = weighted average on every increase (a null cost counts at the current
--   average, so it leaves the average unchanged), last_cost = the cost of the last increase.
-- Added rules: on hand never below 0, reserved never below 0, and a change that lowers availability
-- (on hand - reserved) may not leave on hand below reserved. A reservation hold changes qty_reserved only and writes
-- no movement. Returns the new quantities and the unit cost the movement was written with.
create or replace function inv_stock_apply(
  p_warehouse uuid, p_product uuid, p_material uuid, p_qty_change numeric, p_reserved_change numeric,
  p_unit_cost numeric, p_type text, p_reference text, p_ref_type text, p_ref_id uuid,
  p_location uuid, p_notes text, p_actor uuid)
returns jsonb language plpgsql set search_path = public as $$
declare
  v inv_stock%rowtype;
  v_qty numeric := coalesce(p_qty_change, 0);
  v_res numeric := coalesce(p_reserved_change, 0);
  v_on_hand numeric; v_reserved numeric; v_avg numeric; v_cost numeric; v_total numeric;
begin
  if p_warehouse is null or (p_product is null) = (p_material is null) then perform inv_raise('ITEM_REQUIRED'); end if;
  if v_qty = 0 and v_res = 0 then perform inv_raise('BAD_QUANTITY'); end if;
  perform inv_check_location(p_location, p_warehouse);
  perform inv_item_lock(p_product, p_material);
  v := inv_stock_lock(p_warehouse, p_product, p_material, p_location);
  v_on_hand := v.qty_on_hand + v_qty;
  v_reserved := v.qty_reserved + v_res;
  if v_on_hand < 0 then
    perform inv_raise('INSUFFICIENT_STOCK', jsonb_build_object('item', inv_item_name(p_product, p_material), 'on_hand', v.qty_on_hand, 'requested', -v_qty));
  end if;
  if v_reserved < 0 then perform inv_raise('RESERVED_BELOW_ZERO'); end if;
  if (v_qty - v_res) < 0 and v_on_hand < v_reserved then
    perform inv_raise('INSUFFICIENT_AVAILABLE', jsonb_build_object('item', inv_item_name(p_product, p_material),
      'available', greatest(v.qty_on_hand - v.qty_reserved, 0), 'requested', v_res - v_qty));
  end if;
  v_avg := case when v_qty > 0 and v_on_hand > 0
                then round((v.qty_on_hand * v.avg_cost + v_qty * coalesce(p_unit_cost, v.avg_cost)) / v_on_hand, 4)
                else v.avg_cost end;
  v_cost := coalesce(p_unit_cost, v.avg_cost);
  update inv_stock set
    qty_on_hand = v_on_hand,
    qty_reserved = v_reserved,
    avg_cost = v_avg,
    last_cost = case when v_qty > 0 then coalesce(p_unit_cost, last_cost) else last_cost end,
    location_id = coalesce(location_id, p_location),
    updated_at = now()
  where id = v.id;
  if v_qty <> 0 then
    insert into inv_stock_movements (product_id, material_id, warehouse_id, location_id, movement_type, qty, unit_cost,
                                     reference, reference_type, reference_id, notes, created_by)
    values (p_product, case when p_product is null then p_material end, p_warehouse, p_location, p_type, abs(v_qty), v_cost,
            p_reference, p_ref_type, p_ref_id, p_notes, p_actor);
    if p_product is not null then
      select coalesce(sum(qty_on_hand), 0) into v_total from inv_stock where product_id = p_product;
      update inv_products set qty_on_hand = v_total, updated_at = now() where id = p_product;
    else
      select coalesce(sum(qty_on_hand), 0) into v_total from inv_stock where material_id = p_material;
      update inv_materials set qty_on_hand = v_total, updated_at = now() where id = p_material;
    end if;
  end if;
  return jsonb_build_object('qty_on_hand', v_on_hand, 'qty_reserved', v_reserved, 'avg_cost', v_avg, 'unit_cost', v_cost);
end $$;

-- Status of a purchase order from what was received on its stock lines (the caller holds the order's row lock).
-- Description-only lines (freight, services) are never received through a goods receipt, so they do not keep the order
-- partial: the order is received when every product and material line is.
create or replace function inv_refresh_po_status(p_po uuid) returns text
language plpgsql set search_path = public as $$
declare v_status text; v_n integer; v_any boolean; v_all boolean; v_next text;
begin
  select status into v_status from inv_purchase_orders where id = p_po;
  if not found or v_status = 'cancelled' then return v_status; end if;
  select count(*), coalesce(bool_or(qty_received > 0), false), coalesce(bool_and(qty_received >= qty_ordered), false)
    into v_n, v_any, v_all from inv_purchase_order_items
   where po_id = p_po and (product_id is not null or material_id is not null);
  v_next := case when v_n > 0 and v_all then 'received'
                 when v_any then 'partial'
                 when v_status in ('partial', 'received') then 'ordered'
                 else v_status end;
  if v_next <> v_status then update inv_purchase_orders set status = v_next, updated_at = now() where id = p_po; end if;
  return v_next;
end $$;

-- Documents as JSON (header + lines).
create or replace function inv_goods_receipt_doc(p_id uuid) returns jsonb language sql stable set search_path = public as $$
  select to_jsonb(g) || jsonb_build_object('items', coalesce((select jsonb_agg(to_jsonb(i) order by i.created_at, i.id) from inv_goods_receipt_items i where i.gr_id = g.id), '[]'::jsonb))
  from inv_goods_receipts g where g.id = p_id;
$$;
create or replace function inv_goods_issue_doc(p_id uuid) returns jsonb language sql stable set search_path = public as $$
  select to_jsonb(g) || jsonb_build_object('items', coalesce((select jsonb_agg(to_jsonb(i) order by i.id) from inv_goods_issue_items i where i.gi_id = g.id), '[]'::jsonb))
  from inv_goods_issues g where g.id = p_id;
$$;
create or replace function inv_transfer_doc(p_id uuid) returns jsonb language sql stable set search_path = public as $$
  select to_jsonb(t) || jsonb_build_object('items', coalesce((select jsonb_agg(to_jsonb(i) order by i.id) from inv_stock_transfer_items i where i.transfer_id = t.id), '[]'::jsonb))
  from inv_stock_transfers t where t.id = p_id;
$$;
create or replace function inv_purchase_order_doc(p_id uuid) returns jsonb language sql stable set search_path = public as $$
  select to_jsonb(o) || jsonb_build_object('items', coalesce((select jsonb_agg(to_jsonb(i) order by i.created_at, i.id) from inv_purchase_order_items i where i.po_id = o.id), '[]'::jsonb))
  from inv_purchase_orders o where o.id = p_id;
$$;

-- ---------------------------------------------------------------------------
-- Quantity adjustment
-- p_payload: { warehouse_id, product_id | material_id, qty_adjustment (signed, not 0), cost, location_id, reference, notes }
-- ---------------------------------------------------------------------------
create or replace function inv_post_adjustment(p_payload jsonb, p_actor uuid default null, p_idempotency_key text default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  v_key text := nullif(trim(p_idempotency_key), '');
  v_wh uuid := nullif(p_payload->>'warehouse_id', '')::uuid;
  v_product uuid := nullif(p_payload->>'product_id', '')::uuid;
  v_material uuid := nullif(p_payload->>'material_id', '')::uuid;
  v_qty numeric := nullif(p_payload->>'qty_adjustment', '')::numeric;
  v_cost numeric := nullif(p_payload->>'cost', '')::numeric;
  v_location uuid := nullif(p_payload->>'location_id', '')::uuid;
  v_adj inv_stock_adjustments%rowtype;
  v_moved jsonb;
  v_hash text := md5(p_payload::text || '|' || coalesce(p_actor::text, ''));
begin
  if v_key is not null then
    perform inv_key_lock('stock_adjustment', v_key);
    select * into v_adj from inv_stock_adjustments where idempotency_key = v_key;
    if found then
      perform inv_check_replay(v_adj.request_hash, v_hash);
      return jsonb_build_object('adjustment', to_jsonb(v_adj), 'replayed', true,
        'qty_on_hand', (select qty_on_hand from inv_stock s where s.warehouse_id = v_adj.warehouse_id
                          and (s.product_id = v_adj.product_id or s.material_id = v_adj.material_id)));
    end if;
  end if;
  perform inv_check_warehouse(v_wh);
  perform inv_check_item(v_product, v_material);
  if v_qty is null or v_qty = 0 then perform inv_raise('BAD_QUANTITY'); end if;
  if v_cost is not null and v_cost < 0 then perform inv_raise('BAD_COST'); end if;
  perform inv_check_location(v_location, v_wh);

  insert into inv_stock_adjustments (idempotency_key, request_hash, warehouse_id, location_id, product_id, material_id, qty_change, unit_cost, reference, notes, created_by)
  values (v_key, v_hash, v_wh, v_location, v_product, case when v_product is null then v_material end, v_qty, v_cost,
          nullif(trim(p_payload->>'reference'), ''), nullif(trim(p_payload->>'notes'), ''), p_actor)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning * into v_adj;
  if not found then
    select * into v_adj from inv_stock_adjustments where idempotency_key = v_key;
    perform inv_check_replay(v_adj.request_hash, v_hash);
    return jsonb_build_object('adjustment', to_jsonb(v_adj), 'replayed', true,
      'qty_on_hand', (select qty_on_hand from inv_stock s where s.warehouse_id = v_adj.warehouse_id
                        and (s.product_id = v_adj.product_id or s.material_id = v_adj.material_id)));
  end if;

  v_moved := inv_stock_apply(v_wh, v_product, v_adj.material_id, v_qty, 0, v_cost,
                             case when v_qty > 0 then 'adjustment_in' else 'adjustment_out' end,
                             coalesce(v_adj.reference, v_adj.id::text), 'stock_adjustment', v_adj.id, v_location, v_adj.notes, p_actor);
  return jsonb_build_object('adjustment', to_jsonb(v_adj), 'replayed', false, 'qty_on_hand', (v_moved->>'qty_on_hand')::numeric);
end $$;

-- ---------------------------------------------------------------------------
-- Goods receipt
-- p_payload: { supplier_id, warehouse_id, po_id, gr_number, receipt_date, delivery_note, invoice_number, notes,
--              items: [{ product_id | material_id, qty_received, unit_cost, location_id, po_item_id }] }
-- Against a purchase order: the order must be 'ordered' or 'partial', the supplier must be the order's supplier, and
-- every line must name a line of that order with the same item. The order lines' qty_received and the order status
-- change in the same transaction, under the order's row lock.
-- ---------------------------------------------------------------------------
create or replace function inv_post_goods_receipt(p_payload jsonb, p_actor uuid default null, p_idempotency_key text default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  v_key text := nullif(trim(p_idempotency_key), '');
  v_wh uuid := nullif(p_payload->>'warehouse_id', '')::uuid;
  v_supplier uuid := nullif(p_payload->>'supplier_id', '')::uuid;
  v_po uuid := nullif(p_payload->>'po_id', '')::uuid;
  v_number text := nullif(trim(p_payload->>'gr_number'), '');
  v_lines jsonb := p_payload->'items';
  v_gr inv_goods_receipts%rowtype;
  v_order inv_purchase_orders%rowtype;
  v_poi inv_purchase_order_items%rowtype;
  v_line record;
  v_ref text;
  v_hash text := md5(p_payload::text || '|' || coalesce(p_actor::text, ''));
  v_over record;
begin
  if v_key is not null then
    -- Same lock as inv_delete_goods_receipt: a retry and a deletion of the same receipt never interleave.
    perform inv_key_lock('goods_receipt', v_key);
    if exists (select 1 from inv_deleted_document_keys where document_type = 'goods_receipt' and idempotency_key = v_key) then
      perform inv_raise('KEY_ALREADY_USED');
    end if;
    select * into v_gr from inv_goods_receipts where idempotency_key = v_key;
    if found then
      perform inv_check_replay(v_gr.request_hash, v_hash);
      return inv_goods_receipt_doc(v_gr.id) || jsonb_build_object('replayed', true);
    end if;
  end if;
  if v_supplier is null then perform inv_raise('SUPPLIER_REQUIRED'); end if;
  perform inv_check_warehouse(v_wh);
  if not exists (select 1 from inv_suppliers where id = v_supplier and is_active) then perform inv_raise('SUPPLIER_NOT_FOUND'); end if;
  if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then perform inv_raise('NO_LINES'); end if;

  if v_po is not null then
    select * into v_order from inv_purchase_orders where id = v_po for update;
    if not found then perform inv_raise('PO_NOT_FOUND'); end if;
    if v_order.status not in ('ordered', 'partial') then perform inv_raise('PO_NOT_RECEIVABLE', jsonb_build_object('status', v_order.status)); end if;
    if v_order.supplier_id is distinct from v_supplier then perform inv_raise('PO_SUPPLIER_MISMATCH'); end if;
  end if;

  -- Validate every line before the first write.
  for v_line in
    select nullif(l.v->>'product_id', '')::uuid as product_id, nullif(l.v->>'material_id', '')::uuid as material_id,
           nullif(l.v->>'qty_received', '')::numeric as qty, nullif(l.v->>'unit_cost', '')::numeric as cost,
           nullif(l.v->>'location_id', '')::uuid as location_id, nullif(l.v->>'po_item_id', '')::uuid as po_item_id
    from jsonb_array_elements(v_lines) l(v)
  loop
    perform inv_check_item(v_line.product_id, v_line.material_id);
    if v_line.qty is null or v_line.qty <= 0 then perform inv_raise('BAD_QUANTITY'); end if;
    if v_line.cost is not null and v_line.cost < 0 then perform inv_raise('BAD_COST'); end if;
    perform inv_check_location(v_line.location_id, v_wh);
    if v_po is null then
      if v_line.po_item_id is not null then perform inv_raise('PO_LINE_MISMATCH'); end if;
    else
      if v_line.po_item_id is null then perform inv_raise('PO_LINE_REQUIRED'); end if;
      select * into v_poi from inv_purchase_order_items where id = v_line.po_item_id and po_id = v_po;
      if not found then perform inv_raise('PO_LINE_MISMATCH'); end if;
      if v_poi.product_id is distinct from v_line.product_id or v_poi.material_id is distinct from v_line.material_id then
        perform inv_raise('PO_ITEM_MISMATCH');
      end if;
    end if;
  end loop;
  -- No order line may receive more than it ordered (all lines of this receipt together, under the order's lock).
  if v_po is not null then
    select poi.qty_ordered, poi.qty_received, sum(round(l.qty, 4)) as incoming, poi.product_id, poi.material_id into v_over
      from (select nullif(x.v->>'po_item_id', '')::uuid as po_item_id, nullif(x.v->>'qty_received', '')::numeric as qty
              from jsonb_array_elements(v_lines) x(v)) l
      join inv_purchase_order_items poi on poi.id = l.po_item_id
     group by poi.id, poi.qty_ordered, poi.qty_received, poi.product_id, poi.material_id
    having poi.qty_received + sum(round(l.qty, 4)) > poi.qty_ordered
     limit 1;
    if found then
      perform inv_raise('PO_OVER_RECEIPT', jsonb_build_object('item', inv_item_name(v_over.product_id, v_over.material_id),
        'ordered', v_over.qty_ordered, 'received', v_over.qty_received, 'incoming', v_over.incoming));
    end if;
  end if;
  if v_number is not null and exists (select 1 from inv_goods_receipts where gr_number = v_number) then perform inv_raise('DUPLICATE_NUMBER'); end if;

  insert into inv_goods_receipts (gr_number, po_id, supplier_id, warehouse_id, receipt_date, delivery_note, invoice_number, notes, received_by, idempotency_key, request_hash)
  values (v_number, v_po, v_supplier, v_wh, coalesce(nullif(p_payload->>'receipt_date', '')::date, current_date),
          nullif(trim(p_payload->>'delivery_note'), ''), nullif(trim(p_payload->>'invoice_number'), ''), nullif(trim(p_payload->>'notes'), ''),
          p_actor, v_key, v_hash)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning * into v_gr;
  if not found then
    select * into v_gr from inv_goods_receipts where idempotency_key = v_key;
    perform inv_check_replay(v_gr.request_hash, v_hash);
    return inv_goods_receipt_doc(v_gr.id) || jsonb_build_object('replayed', true);
  end if;

  v_ref := coalesce(v_gr.gr_number, v_gr.id::text);
  for v_line in
    select nullif(l.v->>'product_id', '')::uuid as product_id, nullif(l.v->>'material_id', '')::uuid as material_id,
           nullif(l.v->>'qty_received', '')::numeric as qty, coalesce(nullif(l.v->>'unit_cost', '')::numeric, 0) as cost,
           nullif(l.v->>'location_id', '')::uuid as location_id, nullif(l.v->>'po_item_id', '')::uuid as po_item_id
    from jsonb_array_elements(v_lines) with ordinality l(v, ord)
    order by coalesce(nullif(l.v->>'product_id', '')::uuid, nullif(l.v->>'material_id', '')::uuid), l.ord
  loop
    insert into inv_goods_receipt_items (gr_id, product_id, material_id, po_item_id, qty_received, unit_cost, location_id)
    values (v_gr.id, v_line.product_id, v_line.material_id, v_line.po_item_id, v_line.qty, v_line.cost, v_line.location_id);
    perform inv_stock_apply(v_wh, v_line.product_id, v_line.material_id, v_line.qty, 0, v_line.cost, 'receipt',
                            v_ref, 'goods_receipt', v_gr.id, v_line.location_id, null, p_actor);
    if v_line.po_item_id is not null then
      update inv_purchase_order_items set qty_received = qty_received + v_line.qty where id = v_line.po_item_id;
    end if;
  end loop;
  if v_po is not null then perform inv_refresh_po_status(v_po); end if;
  return inv_goods_receipt_doc(v_gr.id) || jsonb_build_object('replayed', false);
end $$;

-- Deleting a goods receipt takes its stock out again (refused when it has already left the warehouse or is reserved),
-- reverses its effect on the weighted average cost, gives the purchase order lines their quantity back and refreshes
-- the order status. A second call finds no receipt.
-- Cost: the remaining stock keeps value (on hand x average) - (qty x receipt cost). Receive 10 at 2 and 10 at 4
-- (average 3), delete the second: 10 remain at 2. When that value would be negative (stock issued since at a lower
-- average) the deletion is refused (INV:VALUATION_REVERSAL): correct it with an adjustment instead. last_cost becomes
-- the cost of the latest remaining increase of that item in that warehouse.
create or replace function inv_delete_goods_receipt(p_id uuid, p_actor uuid default null)
returns jsonb language plpgsql set search_path = public as $$
declare v_gr inv_goods_receipts%rowtype; v_line record; v_ref text; v_key text; v_s inv_stock%rowtype; v_rem numeric; v_avg numeric; v_val numeric;
begin
  select idempotency_key into v_key from inv_goods_receipts where id = p_id;
  perform inv_key_lock('goods_receipt', v_key);          -- same lock as a retried post of this receipt
  select * into v_gr from inv_goods_receipts where id = p_id for update;
  if not found then perform inv_raise('NOT_FOUND'); end if;
  if v_gr.po_id is not null then perform 1 from inv_purchase_orders where id = v_gr.po_id for update; end if;
  v_ref := coalesce(v_gr.gr_number, v_gr.id::text);
  for v_line in
    select * from inv_goods_receipt_items
    where gr_id = p_id and qty_received > 0 and (product_id is not null or material_id is not null)
    order by coalesce(product_id, material_id), id
  loop
    perform inv_item_lock(v_line.product_id, v_line.material_id);
    v_s := inv_stock_lock(v_gr.warehouse_id, v_line.product_id, v_line.material_id);
    v_rem := v_s.qty_on_hand - v_line.qty_received;
    v_val := v_s.qty_on_hand * v_s.avg_cost - v_line.qty_received * coalesce(v_line.unit_cost, v_s.avg_cost);
    v_avg := case when v_rem > 0 then round(greatest(v_val, 0) / v_rem, 4) else v_s.avg_cost end;
    perform inv_stock_apply(v_gr.warehouse_id, v_line.product_id, v_line.material_id, -v_line.qty_received, 0, v_line.unit_cost,
                            'adjustment_out', v_ref, 'goods_receipt_deleted', p_id, v_line.location_id, null, p_actor);
    -- After the quantity checks of inv_stock_apply (clearer message first): the value left must not be negative, also
    -- when no quantity is left (0.005: the rounding of a 4-decimal average). Raising here rolls the whole deletion back.
    if v_val < -0.005 then
      perform inv_raise('VALUATION_REVERSAL', jsonb_build_object('item', inv_item_name(v_line.product_id, v_line.material_id)));
    end if;
    update inv_stock set avg_cost = v_avg,
      last_cost = (select m.unit_cost from inv_stock_movements m
                    where m.warehouse_id = v_gr.warehouse_id
                      and (m.product_id = v_line.product_id or m.material_id = v_line.material_id)
                      and m.movement_type in ('receipt', 'adjustment_in', 'transfer_in', 'return_in')
                      and m.reference_id is distinct from p_id
                      -- not the receipt of a goods receipt deleted earlier (its stock went out again)
                      and not (m.reference_type = 'goods_receipt' and not exists (select 1 from inv_goods_receipts g where g.id = m.reference_id))
                    order by m.created_at desc, m.id desc limit 1)
     where id = v_s.id;
    if v_line.po_item_id is not null then
      update inv_purchase_order_items set qty_received = greatest(0, qty_received - v_line.qty_received) where id = v_line.po_item_id;
    end if;
  end loop;
  if v_gr.idempotency_key is not null then
    insert into inv_deleted_document_keys (document_type, idempotency_key, document_id, deleted_by)
    values ('goods_receipt', v_gr.idempotency_key, p_id, p_actor) on conflict do nothing;
  end if;
  delete from inv_goods_receipts where id = p_id;            -- its lines go with it (on delete cascade)
  if v_gr.po_id is not null then perform inv_refresh_po_status(v_gr.po_id); end if;
  return jsonb_build_object('ok', true, 'id', p_id);
end $$;

-- ---------------------------------------------------------------------------
-- Goods issue
-- p_payload: { warehouse_id, gi_number, issue_date, issued_to, reference_type, reference_id, notes,
--              items: [{ product_id | material_id, qty_issued, unit_cost }] }   (no unit cost: the average cost)
-- ---------------------------------------------------------------------------
create or replace function inv_post_goods_issue(p_payload jsonb, p_actor uuid default null, p_idempotency_key text default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  v_key text := nullif(trim(p_idempotency_key), '');
  v_wh uuid := nullif(p_payload->>'warehouse_id', '')::uuid;
  v_number text := nullif(trim(p_payload->>'gi_number'), '');
  v_ref_type text := nullif(p_payload->>'reference_type', '');
  v_lines jsonb := p_payload->'items';
  v_gi inv_goods_issues%rowtype;
  v_line record; v_moved jsonb; v_ref text;
  v_hash text := md5(p_payload::text || '|' || coalesce(p_actor::text, ''));
begin
  if v_key is not null then
    perform inv_key_lock('goods_issue', v_key);
    select * into v_gi from inv_goods_issues where idempotency_key = v_key;
    if found then
      perform inv_check_replay(v_gi.request_hash, v_hash);
      return inv_goods_issue_doc(v_gi.id) || jsonb_build_object('replayed', true);
    end if;
  end if;
  perform inv_check_warehouse(v_wh);
  if v_ref_type is not null and v_ref_type not in ('project', 'department', 'sales_order', 'other') then perform inv_raise('BAD_REFERENCE_TYPE'); end if;
  if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then perform inv_raise('NO_LINES'); end if;
  for v_line in
    select nullif(l.v->>'product_id', '')::uuid as product_id, nullif(l.v->>'material_id', '')::uuid as material_id,
           nullif(l.v->>'qty_issued', '')::numeric as qty, nullif(l.v->>'unit_cost', '')::numeric as cost
    from jsonb_array_elements(v_lines) l(v)
  loop
    perform inv_check_item(v_line.product_id, v_line.material_id);
    if v_line.qty is null or v_line.qty <= 0 then perform inv_raise('BAD_QUANTITY'); end if;
    if v_line.cost is not null and v_line.cost < 0 then perform inv_raise('BAD_COST'); end if;
  end loop;
  if v_number is not null and exists (select 1 from inv_goods_issues where gi_number = v_number) then perform inv_raise('DUPLICATE_NUMBER'); end if;

  insert into inv_goods_issues (gi_number, warehouse_id, issue_date, issued_to, reference_type, reference_id, notes, issued_by, idempotency_key, request_hash)
  values (v_number, v_wh, coalesce(nullif(p_payload->>'issue_date', '')::date, current_date), nullif(trim(p_payload->>'issued_to'), ''),
          v_ref_type, nullif(p_payload->>'reference_id', '')::uuid, nullif(trim(p_payload->>'notes'), ''), p_actor, v_key, v_hash)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning * into v_gi;
  if not found then
    select * into v_gi from inv_goods_issues where idempotency_key = v_key;
    perform inv_check_replay(v_gi.request_hash, v_hash);
    return inv_goods_issue_doc(v_gi.id) || jsonb_build_object('replayed', true);
  end if;

  v_ref := coalesce(v_gi.gi_number, v_gi.id::text);
  for v_line in
    select nullif(l.v->>'product_id', '')::uuid as product_id, nullif(l.v->>'material_id', '')::uuid as material_id,
           nullif(l.v->>'qty_issued', '')::numeric as qty, nullif(l.v->>'unit_cost', '')::numeric as cost
    from jsonb_array_elements(v_lines) with ordinality l(v, ord)
    order by coalesce(nullif(l.v->>'product_id', '')::uuid, nullif(l.v->>'material_id', '')::uuid), l.ord
  loop
    v_moved := inv_stock_apply(v_wh, v_line.product_id, v_line.material_id, -v_line.qty, 0, v_line.cost, 'issue',
                               v_ref, 'goods_issue', v_gi.id, null, null, p_actor);
    insert into inv_goods_issue_items (gi_id, product_id, material_id, qty_issued, unit_cost)
    values (v_gi.id, v_line.product_id, v_line.material_id, v_line.qty, (v_moved->>'unit_cost')::numeric);
  end loop;
  return inv_goods_issue_doc(v_gi.id) || jsonb_build_object('replayed', false);
end $$;

-- ---------------------------------------------------------------------------
-- Warehouse transfer: both legs of every line in one transaction, at the source's average cost.
-- p_payload: { from_warehouse_id, to_warehouse_id, transfer_number, transfer_date, notes,
--              items: [{ product_id | material_id, qty }] }
-- ---------------------------------------------------------------------------
create or replace function inv_post_transfer(p_payload jsonb, p_actor uuid default null, p_idempotency_key text default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  v_key text := nullif(trim(p_idempotency_key), '');
  v_from uuid := nullif(p_payload->>'from_warehouse_id', '')::uuid;
  v_to uuid := nullif(p_payload->>'to_warehouse_id', '')::uuid;
  v_number text := nullif(trim(p_payload->>'transfer_number'), '');
  v_lines jsonb := p_payload->'items';
  v_tr inv_stock_transfers%rowtype;
  v_line record; v_out jsonb; v_ref text;
  v_hash text := md5(p_payload::text || '|' || coalesce(p_actor::text, ''));
begin
  if v_key is not null then
    perform inv_key_lock('stock_transfer', v_key);
    select * into v_tr from inv_stock_transfers where idempotency_key = v_key;
    if found then
      perform inv_check_replay(v_tr.request_hash, v_hash);
      return inv_transfer_doc(v_tr.id) || jsonb_build_object('replayed', true);
    end if;
  end if;
  if v_from is null then perform inv_raise('WAREHOUSE_REQUIRED'); end if;
  if v_to is null then perform inv_raise('WAREHOUSE_REQUIRED'); end if;
  if v_from = v_to then perform inv_raise('SAME_WAREHOUSE'); end if;
  perform inv_check_warehouse(v_from);
  perform inv_check_warehouse(v_to);
  if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then perform inv_raise('NO_LINES'); end if;
  for v_line in
    select nullif(l.v->>'product_id', '')::uuid as product_id, nullif(l.v->>'material_id', '')::uuid as material_id,
           nullif(l.v->>'qty', '')::numeric as qty
    from jsonb_array_elements(v_lines) l(v)
  loop
    perform inv_check_item(v_line.product_id, v_line.material_id);
    if v_line.qty is null or v_line.qty <= 0 then perform inv_raise('BAD_QUANTITY'); end if;
  end loop;
  if v_number is not null and exists (select 1 from inv_stock_transfers where transfer_number = v_number) then perform inv_raise('DUPLICATE_NUMBER'); end if;

  insert into inv_stock_transfers (transfer_number, from_warehouse_id, to_warehouse_id, transfer_date, notes, created_by, idempotency_key, request_hash)
  values (v_number, v_from, v_to, coalesce(nullif(p_payload->>'transfer_date', '')::date, current_date), nullif(trim(p_payload->>'notes'), ''), p_actor, v_key, v_hash)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning * into v_tr;
  if not found then
    select * into v_tr from inv_stock_transfers where idempotency_key = v_key;
    perform inv_check_replay(v_tr.request_hash, v_hash);
    return inv_transfer_doc(v_tr.id) || jsonb_build_object('replayed', true);
  end if;

  v_ref := coalesce(v_tr.transfer_number, v_tr.id::text);
  for v_line in
    select nullif(l.v->>'product_id', '')::uuid as product_id, nullif(l.v->>'material_id', '')::uuid as material_id,
           nullif(l.v->>'qty', '')::numeric as qty
    from jsonb_array_elements(v_lines) with ordinality l(v, ord)
    order by coalesce(nullif(l.v->>'product_id', '')::uuid, nullif(l.v->>'material_id', '')::uuid), l.ord
  loop
    -- Item first (the protocol of inv_item_lock), then both stock rows in warehouse-id order: two opposite transfers
    -- cannot deadlock.
    perform inv_item_lock(v_line.product_id, v_line.material_id);
    if v_from < v_to then
      perform inv_stock_lock(v_from, v_line.product_id, v_line.material_id);
      perform inv_stock_lock(v_to, v_line.product_id, v_line.material_id);
    else
      perform inv_stock_lock(v_to, v_line.product_id, v_line.material_id);
      perform inv_stock_lock(v_from, v_line.product_id, v_line.material_id);
    end if;
    insert into inv_stock_transfer_items (transfer_id, product_id, material_id, qty)
    values (v_tr.id, v_line.product_id, v_line.material_id, v_line.qty);
    v_out := inv_stock_apply(v_from, v_line.product_id, v_line.material_id, -v_line.qty, 0, null, 'transfer_out',
                             v_ref, 'stock_transfer', v_tr.id, null, null, p_actor);
    perform inv_stock_apply(v_to, v_line.product_id, v_line.material_id, v_line.qty, 0, (v_out->>'unit_cost')::numeric, 'transfer_in',
                            v_ref, 'stock_transfer', v_tr.id, null, null, p_actor);
  end loop;
  return inv_transfer_doc(v_tr.id) || jsonb_build_object('replayed', false);
end $$;

-- ---------------------------------------------------------------------------
-- Reservations
-- p_payload: { warehouse_id, product_id | material_id, qty, reference_type, reference_id, reference_label, notes }
-- ---------------------------------------------------------------------------
create or replace function inv_create_reservation(p_payload jsonb, p_actor uuid default null, p_idempotency_key text default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  v_key text := nullif(trim(p_idempotency_key), '');
  v_wh uuid := nullif(p_payload->>'warehouse_id', '')::uuid;
  v_product uuid := nullif(p_payload->>'product_id', '')::uuid;
  v_material uuid := nullif(p_payload->>'material_id', '')::uuid;
  v_qty numeric := nullif(p_payload->>'qty', '')::numeric;
  v_ref_type text := coalesce(nullif(p_payload->>'reference_type', ''), 'other');
  v_r inv_stock_reservations%rowtype;
  v_hash text := md5(p_payload::text || '|' || coalesce(p_actor::text, ''));
begin
  if v_key is not null then
    perform inv_key_lock('reservation', v_key);
    select * into v_r from inv_stock_reservations where idempotency_key = v_key;
    if found then
      perform inv_check_replay(v_r.request_hash, v_hash);
      return jsonb_build_object('reservation', to_jsonb(v_r), 'replayed', true);
    end if;
  end if;
  perform inv_check_warehouse(v_wh);
  perform inv_check_item(v_product, v_material);
  if v_qty is null or v_qty <= 0 then perform inv_raise('BAD_QUANTITY'); end if;
  if v_ref_type not in ('sales_order', 'project', 'other') then perform inv_raise('BAD_REFERENCE_TYPE'); end if;

  insert into inv_stock_reservations (product_id, material_id, warehouse_id, qty, status, reference_type, reference_id, reference_label, notes, reserved_by, idempotency_key, request_hash)
  values (v_product, case when v_product is null then v_material end, v_wh, v_qty, 'active', v_ref_type, nullif(p_payload->>'reference_id', '')::uuid,
          nullif(trim(p_payload->>'reference_label'), ''), nullif(trim(p_payload->>'notes'), ''), p_actor, v_key, v_hash)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning * into v_r;
  if not found then
    select * into v_r from inv_stock_reservations where idempotency_key = v_key;
    perform inv_check_replay(v_r.request_hash, v_hash);
    return jsonb_build_object('reservation', to_jsonb(v_r), 'replayed', true);
  end if;
  perform inv_stock_apply(v_wh, v_product, v_r.material_id, 0, v_qty, null, 'issue', null, null, null, null, null, p_actor);
  return jsonb_build_object('reservation', to_jsonb(v_r), 'replayed', false);
end $$;

-- Release (the hold goes back) or fulfil (the reserved stock goes out). The status changes in the same transaction as
-- the stock, under the reservation's row lock. Calling it again with the same action after it succeeded returns the
-- reservation with replayed = true and moves nothing; the other action is refused (INV:NOT_ACTIVE). The reservation
-- row lock makes a separate idempotency key unnecessary here.
create or replace function inv_settle_reservation(p_id uuid, p_action text, p_actor uuid default null)
returns jsonb language plpgsql set search_path = public as $$
declare v_r inv_stock_reservations%rowtype; v_target text;
begin
  if p_action is null or p_action not in ('release', 'fulfill') then perform inv_raise('BAD_ACTION'); end if;
  v_target := case p_action when 'fulfill' then 'fulfilled' else 'released' end;
  select * into v_r from inv_stock_reservations where id = p_id for update;
  if not found then perform inv_raise('NOT_FOUND'); end if;
  if v_r.status <> 'active' then
    if v_r.status = v_target then return jsonb_build_object('reservation', to_jsonb(v_r), 'replayed', true); end if;
    perform inv_raise('NOT_ACTIVE', jsonb_build_object('status', v_r.status));
  end if;
  if p_action = 'release' then
    perform inv_stock_apply(v_r.warehouse_id, v_r.product_id, v_r.material_id, 0, -v_r.qty, null, 'issue', null, null, null, null, null, p_actor);
  else
    perform inv_stock_apply(v_r.warehouse_id, v_r.product_id, v_r.material_id, -v_r.qty, -v_r.qty, null, 'issue',
                            coalesce(v_r.reference_label, v_r.id::text), 'reservation_fulfilled', v_r.id, null, null, p_actor);
  end if;
  update inv_stock_reservations set status = v_target, released_at = now() where id = p_id returning * into v_r;
  return jsonb_build_object('reservation', to_jsonb(v_r), 'replayed', false);
end $$;

-- ---------------------------------------------------------------------------
-- Purchase order: create, or replace header and lines of a pending order under its row lock. A purchase order moves
-- no stock.
-- p_payload: { id (edit only), supplier_id, po_number, pr_id, currency, expected_delivery, notes,
--              items: [{ product_id | material_id | description, qty_ordered, unit_cost }] }
-- On an edit only the keys present change; "items" present replaces all lines.
-- ---------------------------------------------------------------------------
create or replace function inv_save_purchase_order(p_payload jsonb, p_actor uuid default null, p_idempotency_key text default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  v_key text := nullif(trim(p_idempotency_key), '');
  v_id uuid := nullif(p_payload->>'id', '')::uuid;
  v_lines jsonb := p_payload->'items';
  v_supplier uuid := nullif(p_payload->>'supplier_id', '')::uuid;
  v_po inv_purchase_orders%rowtype;
  v_line record;
  v_replace boolean;
  v_hash text := md5(p_payload::text || '|' || coalesce(p_actor::text, ''));
begin
  if v_id is null and v_key is not null then
    perform inv_key_lock('purchase_order', v_key);
    select * into v_po from inv_purchase_orders where idempotency_key = v_key;
    if found then
      perform inv_check_replay(v_po.request_hash, v_hash);
      return inv_purchase_order_doc(v_po.id) || jsonb_build_object('replayed', true);
    end if;
  end if;
  if v_id is not null then
    select * into v_po from inv_purchase_orders where id = v_id for update;
    if not found then perform inv_raise('NOT_FOUND'); end if;
    if v_po.status <> 'pending' then perform inv_raise('PO_NOT_PENDING', jsonb_build_object('status', v_po.status)); end if;
  end if;

  if v_id is null or p_payload ? 'supplier_id' then
    if v_supplier is null then perform inv_raise('SUPPLIER_REQUIRED'); end if;
    if not exists (select 1 from inv_suppliers where id = v_supplier and is_active) then perform inv_raise('SUPPLIER_NOT_FOUND'); end if;
  end if;
  v_replace := v_id is null or p_payload ? 'items';
  if v_replace then
    if v_lines is null or jsonb_typeof(v_lines) <> 'array' or jsonb_array_length(v_lines) = 0 then perform inv_raise('NO_LINES'); end if;
    for v_line in
      select nullif(l.v->>'product_id', '')::uuid as product_id, nullif(l.v->>'material_id', '')::uuid as material_id,
             nullif(trim(l.v->>'description'), '') as description,
             nullif(l.v->>'qty_ordered', '')::numeric as qty, nullif(l.v->>'unit_cost', '')::numeric as cost
      from jsonb_array_elements(v_lines) l(v)
    loop
      if v_line.product_id is not null or v_line.material_id is not null then
        perform inv_check_item(v_line.product_id, v_line.material_id);
      elsif v_line.description is null then
        perform inv_raise('LINE_NEEDS_ITEM');
      end if;
      if v_line.qty is null or v_line.qty <= 0 then perform inv_raise('BAD_QUANTITY'); end if;
      if v_line.cost is not null and v_line.cost < 0 then perform inv_raise('BAD_COST'); end if;
    end loop;
  end if;

  if v_id is null then
    if nullif(trim(p_payload->>'po_number'), '') is not null
       and exists (select 1 from inv_purchase_orders where po_number = trim(p_payload->>'po_number')) then
      perform inv_raise('DUPLICATE_NUMBER');
    end if;
    insert into inv_purchase_orders (po_number, supplier_id, pr_id, status, total_amount, currency, expected_delivery, notes, created_by, idempotency_key, request_hash)
    values (nullif(trim(p_payload->>'po_number'), ''), v_supplier, nullif(p_payload->>'pr_id', '')::uuid, 'pending', 0,
            coalesce(nullif(trim(p_payload->>'currency'), ''), 'SAR'), nullif(p_payload->>'expected_delivery', '')::date,
            nullif(trim(p_payload->>'notes'), ''), p_actor, v_key, v_hash)
    on conflict (idempotency_key) where idempotency_key is not null do nothing
    returning * into v_po;
    if not found then
      select * into v_po from inv_purchase_orders where idempotency_key = v_key;
      perform inv_check_replay(v_po.request_hash, v_hash);
      return inv_purchase_order_doc(v_po.id) || jsonb_build_object('replayed', true);
    end if;
  else
    update inv_purchase_orders set
      supplier_id = case when p_payload ? 'supplier_id' then v_supplier else supplier_id end,
      expected_delivery = case when p_payload ? 'expected_delivery' then nullif(p_payload->>'expected_delivery', '')::date else expected_delivery end,
      notes = case when p_payload ? 'notes' then nullif(trim(p_payload->>'notes'), '') else notes end,
      currency = case when p_payload ? 'currency' then coalesce(nullif(trim(p_payload->>'currency'), ''), 'SAR') else currency end,
      updated_at = now()
    where id = v_id
    returning * into v_po;
  end if;

  if v_replace then
    delete from inv_purchase_order_items where po_id = v_po.id;
    insert into inv_purchase_order_items (po_id, product_id, material_id, description, qty_ordered, qty_received, unit_cost)
    select v_po.id, nullif(l.v->>'product_id', '')::uuid,
           case when nullif(l.v->>'product_id', '') is null then nullif(l.v->>'material_id', '')::uuid end,
           nullif(trim(l.v->>'description'), ''), (l.v->>'qty_ordered')::numeric, 0, coalesce(nullif(l.v->>'unit_cost', '')::numeric, 0)
    from jsonb_array_elements(v_lines) with ordinality l(v, ord) order by l.ord;
    update inv_purchase_orders
       set total_amount = (select round(coalesce(sum(qty_ordered * unit_cost), 0), 2) from inv_purchase_order_items where po_id = v_po.id)
     where id = v_po.id;
  end if;
  return inv_purchase_order_doc(v_po.id) || jsonb_build_object('replayed', false);
end $$;

-- ---------------------------------------------------------------------------
-- Grants. Same rule as acc-schema-v20-function-grants.sql: the app calls these with the service role and nothing
-- else may. Only the functions of inv-schema-v12 and this file, listed by name; safe to run again.
-- ---------------------------------------------------------------------------
do $grants$
declare
  f record;
  r text;
begin
  for f in
    select p.oid::regprocedure as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
      and p.proname = any (array[                -- only the functions of v12 and v13, by name: nothing else changes
        'inv_import_preflight',
        'inv_raise', 'inv_item_name', 'inv_check_warehouse', 'inv_check_item', 'inv_check_location', 'inv_key_lock',
        'inv_check_replay', 'inv_item_lock', 'inv_stock_lock', 'inv_stock_apply', 'inv_refresh_po_status',
        'inv_goods_receipt_doc', 'inv_goods_issue_doc', 'inv_transfer_doc', 'inv_purchase_order_doc',
        'inv_post_adjustment', 'inv_post_goods_receipt', 'inv_delete_goods_receipt', 'inv_post_goods_issue',
        'inv_post_transfer', 'inv_create_reservation', 'inv_settle_reservation', 'inv_save_purchase_order'])
  loop
    execute format('revoke all on function %s from public', f.sig);
    foreach r in array array['anon', 'authenticated'] loop
      if exists (select 1 from pg_roles where rolname = r) then
        execute format('revoke all on function %s from %I', f.sig, r);
      end if;
    end loop;
    if exists (select 1 from pg_roles where rolname = 'service_role') then
      execute format('grant execute on function %s to service_role', f.sig);
    end if;
  end loop;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on table inv_stock_adjustments from %I', r);
      execute format('revoke all on table inv_deleted_document_keys from %I', r);
    end if;
  end loop;
end
$grants$;

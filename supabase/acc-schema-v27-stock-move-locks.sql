-- =============================================================================
-- AL FAROOQUE ERP — Accounting stock moves follow the Inventory locking and reservation rules
-- Version: acc-schema-v27-stock-move-locks
-- Run AFTER inv-schema-v13-stock-transactions.sql (it uses inv_item_lock).
--
-- STATUS: WRITTEN, NOT APPLIED (2026-12-17).
--
-- acc_stock_move (acc-schema-v05) is the stock mover of posted Accounting documents (sales invoices, purchase invoices
-- to a warehouse, their credit and debit notes and reversals). Two gaps against Inventory v13:
--   * It locked only the stock row of one warehouse, then recomputed the item's total from all warehouses. Two
--     transactions moving the same item in different warehouses could each compute the total without the other's
--     change, leaving inv_products / inv_materials.qty_on_hand wrong. It now takes the item lock first
--     (inv_item_lock, FOR NO KEY UPDATE on the item row), exactly like inv_stock_apply, so totals are computed one
--     transaction at a time and always equal the sum over warehouses.
--   * It ignored qty_reserved, so a sales invoice could take stock that Inventory had reserved for a project, leaving
--     availability negative. An outgoing move may now take only the available quantity (on hand - reserved):
--     ACC:STOCK_RESERVED otherwise. Release the reservation in Inventory first (or fulfil it there).
--     With both movers enforcing it, inv_stock gets the table rule qty_reserved <= qty_on_hand.
--
-- Same signature, same movements, same cost rule; only the two checks above are added. inv_stock had 0 rows in
-- production on 2026-12-17, so the new constraint cannot fail on existing data. Additive otherwise: nothing dropped.
-- Tested by apps/accounting/lib/stockMoveLocks.db.test.js and apps/inventory/lib/stockTransactions.db.test.js.
-- =============================================================================
begin;

create or replace function acc_stock_move(p_warehouse uuid, p_product uuid, p_material uuid, p_qty_change numeric, p_unit_cost numeric,
                                          p_type text, p_reference text, p_ref_type text, p_ref_id uuid, p_actor uuid)
returns void language plpgsql as $$
declare v_stock inv_stock%rowtype; v_new numeric; v_total numeric;
begin
  if p_warehouse is null or (p_product is null and p_material is null) or p_qty_change = 0 then return; end if;
  perform inv_item_lock(p_product, case when p_product is null then p_material end);   -- item first, then its stock row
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
    if p_qty_change < 0 and v_new < coalesce(v_stock.qty_reserved, 0) then raise exception 'ACC:STOCK_RESERVED'; end if;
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

do $constraint$
begin
  if not exists (select 1 from pg_constraint where conname = 'inv_stock_reserved_within_on_hand' and conrelid = 'public.inv_stock'::regclass) then
    alter table inv_stock add constraint inv_stock_reserved_within_on_hand check (qty_reserved <= qty_on_hand);
  end if;
end
$constraint$;

-- The function keeps its grants (create or replace does not change them); acc-schema-v20-function-grants.sql is
-- re-run after this file as after every Accounting migration.

commit;

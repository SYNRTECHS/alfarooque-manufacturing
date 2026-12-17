-- =============================================================================
-- AL FAROOQUE ERP — Sales order transitions as one database transaction each
-- Version: inv-schema-v14-sales-order-transitions
-- Run AFTER inv-schema-v13-stock-transactions.sql and acc-schema-v05 (acc_save_invoice).
--
-- STATUS: WRITTEN, NOT APPLIED (2026-12-17). Additive: three functions, one trigger, one unique index. sales_orders had
-- 0 rows in production.
--
-- The Projects app moved a sales order (reserve, deliver, invoice, mark paid, cancel) with several separate requests:
-- a failure in the middle left some lines reserved while the order stayed Draft, two clicks could both act, and the
-- invoice was written straight into acc_invoices with VAT 0, "mark paid" set an invoice Paid with no payment, and a
-- cancel wrote invoice status and stock directly. so_transition does the whole step in one transaction under the
-- order's row lock, through the functions that own each rule:
--   reserve  Draft -> Reserved: every stock line (item + warehouse) gets an active reservation of its quantity
--            (inv_create_reservation); a line already linked must hold a matching active reservation.
--   deliver  Reserved -> Delivered: every stock line's reservation is fulfilled (inv_settle_reservation).
--   invoice  Delivered (or Draft without stock lines) -> Invoiced: a Draft sales invoice through acc_save_invoice
--            (VAT by Accounting's own rule; no warehouse, so it moves no stock), linked to the order and project.
--   paid     Invoiced -> Paid only when the invoice is Paid in Accounting (receipts allocated there).
--   cancel   any status but Paid/Cancelled -> Cancelled, refused while the order's invoice is not Cancelled or
--            Reversed; active reservations are released, fulfilled ones returned to stock (inv_post_adjustment).
-- A refusal raises 'SO:<CODE>' (or the INV:/ACC: code of the function underneath); nothing is half done.
-- =============================================================================
begin;

-- One line per reservation (sales_orders had 0 rows in production, so this cannot fail on existing data).
create unique index if not exists idx_sales_order_lines_reservation on sales_order_lines (reservation_id) where reservation_id is not null;

-- Lines change only while their order is Draft. The trigger takes the order row FOR SHARE, so it waits while
-- so_transition holds the order FOR UPDATE and then sees the new status. so_transition itself only links a
-- reservation (reservation_id), which is allowed. Deleting a Draft order removes its lines (cascade).
create or replace function so_lines_guard() returns trigger language plpgsql set search_path = public as $$
declare v_status text;
begin
  if tg_op = 'UPDATE' and (new.sales_order_id, new.description, new.inv_product_id, new.inv_material_id, new.qty, new.unit_price, new.warehouse_id)
                          is not distinct from (old.sales_order_id, old.description, old.inv_product_id, old.inv_material_id, old.qty, old.unit_price, old.warehouse_id) then
    return new;
  end if;
  select status into v_status from sales_orders where id = case when tg_op = 'DELETE' then old.sales_order_id else new.sales_order_id end for share;
  if v_status is not null and v_status <> 'Draft' then raise exception 'SO:LINES_LOCKED'; end if;
  if tg_op = 'UPDATE' and old.sales_order_id is distinct from new.sales_order_id then
    select status into v_status from sales_orders where id = old.sales_order_id for share;
    if v_status is not null and v_status <> 'Draft' then raise exception 'SO:LINES_LOCKED'; end if;
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end $$;
drop trigger if exists trg_so_lines_guard on sales_order_lines;
create trigger trg_so_lines_guard before insert or update or delete on sales_order_lines for each row execute function so_lines_guard();

-- A reservation used by a sales order line must be that order's own (reference sales_order + order id).
create or replace function so_own_reservation(p_reservation uuid, p_order uuid) returns inv_stock_reservations
language plpgsql set search_path = public as $$
declare v inv_stock_reservations%rowtype;
begin
  select * into v from inv_stock_reservations where id = p_reservation for update;
  if not found or v.reference_type is distinct from 'sales_order' or v.reference_id is distinct from p_order then
    raise exception 'SO:RESERVATION_MISMATCH';
  end if;
  return v;
end $$;

create or replace function so_transition(p_id uuid, p_action text, p_actor uuid default null)
returns jsonb language plpgsql set search_path = public as $$
declare
  v_so sales_orders%rowtype;
  v_line sales_order_lines%rowtype;
  v_r inv_stock_reservations%rowtype;
  v_res jsonb;
  v_inv record;
  v_doc jsonb;
  v_ref text;
  v_stock_lines integer;
begin
  if p_action is null or p_action not in ('reserve', 'deliver', 'invoice', 'paid', 'cancel') then raise exception 'SO:BAD_ACTION'; end if;
  select * into v_so from sales_orders where id = p_id for update;
  if not found then raise exception 'SO:NOT_FOUND'; end if;
  v_ref := coalesce(v_so.so_number, v_so.id::text);
  select count(*) into v_stock_lines from sales_order_lines
   where sales_order_id = p_id and (inv_product_id is not null or inv_material_id is not null) and warehouse_id is not null;

  if p_action = 'reserve' then
    if v_so.status <> 'Draft' then raise exception 'SO:WRONG_STATUS'; end if;
    for v_line in select * from sales_order_lines where sales_order_id = p_id
                   and (inv_product_id is not null or inv_material_id is not null) and warehouse_id is not null
                   order by coalesce(inv_product_id, inv_material_id), id loop
      if v_line.qty is null or v_line.qty <= 0 then raise exception 'SO:BAD_QUANTITY'; end if;
      if v_line.reservation_id is not null then
        v_r := so_own_reservation(v_line.reservation_id, v_so.id);
        if v_r.status <> 'active' or v_r.qty <> v_line.qty or v_r.warehouse_id <> v_line.warehouse_id
           or v_r.product_id is distinct from v_line.inv_product_id
           or (v_line.inv_product_id is null and v_r.material_id is distinct from v_line.inv_material_id) then
          raise exception 'SO:RESERVATION_MISMATCH';
        end if;
        continue;
      end if;
      v_res := inv_create_reservation(jsonb_build_object(
        'warehouse_id', v_line.warehouse_id, 'product_id', v_line.inv_product_id,
        'material_id', case when v_line.inv_product_id is null then v_line.inv_material_id end, 'qty', v_line.qty,
        'reference_type', 'sales_order', 'reference_id', v_so.id, 'reference_label', v_ref), p_actor, null);
      update sales_order_lines set reservation_id = (v_res->'reservation'->>'id')::uuid where id = v_line.id and reservation_id is null;
      if not found then raise exception 'SO:WRONG_STATUS'; end if;
    end loop;
    update sales_orders set status = 'Reserved', updated_at = now() where id = p_id;

  elsif p_action = 'deliver' then
    if v_so.status <> 'Reserved' then raise exception 'SO:WRONG_STATUS'; end if;
    for v_line in select * from sales_order_lines where sales_order_id = p_id
                   and (inv_product_id is not null or inv_material_id is not null) and warehouse_id is not null
                   order by coalesce(inv_product_id, inv_material_id), id loop
      if v_line.reservation_id is null then raise exception 'SO:RESERVATION_MISSING'; end if;
      v_r := so_own_reservation(v_line.reservation_id, v_so.id);
      if v_r.qty <> v_line.qty or v_r.warehouse_id <> v_line.warehouse_id or v_r.product_id is distinct from v_line.inv_product_id
         or (v_line.inv_product_id is null and v_r.material_id is distinct from v_line.inv_material_id) then
        raise exception 'SO:RESERVATION_MISMATCH';
      end if;
      perform inv_settle_reservation(v_line.reservation_id, 'fulfill', p_actor);
    end loop;
    update sales_orders set status = 'Delivered', updated_at = now() where id = p_id;

  elsif p_action = 'invoice' then
    if not (v_so.status = 'Delivered' or (v_so.status = 'Draft' and v_stock_lines = 0)) then raise exception 'SO:WRONG_STATUS'; end if;
    if exists (select 1 from sales_order_lines where sales_order_id = p_id and (qty is null or qty <= 0)) then raise exception 'SO:BAD_QUANTITY'; end if;
    if not exists (select 1 from sales_order_lines where sales_order_id = p_id) then raise exception 'SO:NO_LINES'; end if;
    v_doc := acc_save_invoice(jsonb_build_object(
      'customer_name', v_so.customer_name, 'invoice_date', (now() at time zone 'Asia/Riyadh')::date,
      'currency', v_so.currency, 'project_id', v_so.project_id, 'notes', 'Sales order ' || v_ref,
      'lines', (select jsonb_agg(jsonb_build_object('description', coalesce(nullif(trim(l.description), ''), 'Item'), 'qty', l.qty,
                                                    'unit_price', l.unit_price, 'discount_pct', 0, 'inv_product_id', l.inv_product_id)
                                 order by l.created_at, l.id)
                  from sales_order_lines l where l.sales_order_id = p_id)), p_actor);
    update sales_orders set status = 'Invoiced', invoice_id = (v_doc->'invoice'->>'id')::uuid, updated_at = now() where id = p_id;

  elsif p_action = 'paid' then
    if v_so.status <> 'Invoiced' then raise exception 'SO:WRONG_STATUS'; end if;
    select status into v_inv from acc_invoices where id = v_so.invoice_id;
    if v_inv.status is distinct from 'Paid' then raise exception 'SO:INVOICE_NOT_PAID'; end if;
    update sales_orders set status = 'Paid', updated_at = now() where id = p_id;

  else -- cancel
    if v_so.status in ('Paid', 'Cancelled') then raise exception 'SO:WRONG_STATUS'; end if;
    if v_so.invoice_id is not null then
      select status, invoice_number into v_inv from acc_invoices where id = v_so.invoice_id;
      if found and v_inv.status not in ('Cancelled', 'Reversed') then
        raise exception using message = case when v_inv.status = 'Draft' then 'SO:INVOICE_DRAFT_OPEN' else 'SO:INVOICE_POSTED' end,
          detail = coalesce(v_inv.invoice_number, '');
      end if;
    end if;
    for v_line in select * from sales_order_lines where sales_order_id = p_id and reservation_id is not null
                   order by coalesce(inv_product_id, inv_material_id), id loop
      v_r := so_own_reservation(v_line.reservation_id, v_so.id);
      if v_r.status = 'active' then
        perform inv_settle_reservation(v_r.id, 'release', p_actor);
      elsif v_r.status = 'fulfilled' then
        perform inv_post_adjustment(jsonb_build_object('warehouse_id', v_r.warehouse_id, 'product_id', v_r.product_id,
          'material_id', case when v_r.product_id is null then v_r.material_id end, 'qty_adjustment', v_r.qty,
          'reference', v_ref, 'notes', 'Sales order ' || v_ref || ' cancelled after delivery'), p_actor, null);
      end if;
    end loop;
    update sales_orders set status = 'Cancelled', updated_at = now() where id = p_id;
  end if;

  return (select to_jsonb(s) from sales_orders s where s.id = p_id);
end $$;

do $grants$
declare r text;
begin
  revoke all on function so_transition(uuid, text, uuid) from public;
  revoke all on function so_own_reservation(uuid, uuid) from public;
  revoke all on function so_lines_guard() from public;
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on function so_transition(uuid, text, uuid) from %I', r);
      execute format('revoke all on function so_own_reservation(uuid, uuid) from %I', r);
    end if;
  end loop;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function so_transition(uuid, text, uuid) to service_role;
    grant execute on function so_own_reservation(uuid, uuid) to service_role;
  end if;
end
$grants$;

commit;

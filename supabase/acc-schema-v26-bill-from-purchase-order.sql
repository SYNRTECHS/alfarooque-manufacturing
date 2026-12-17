-- =============================================================================
-- AL FAROOQUE ERP — Accounting: purchase invoice from an Inventory purchase order
-- Version: acc-schema-v26-bill-from-purchase-order
-- Run AFTER acc-schema-v25-vouchers-journals.sql, then re-run acc-schema-v20-function-grants.sql.
--
-- Additive only: one nullable column, one partial unique index, one trigger and one function. No existing column,
-- row, constraint, policy or function is changed.
--
-- The rule this file enforces (the "double movement" question):
--   Stock of a purchase order arrives through Inventory goods receipts against that order
--   (apps/inventory/lib/stockDocuments.js postGoodsReceipt), which move stock and raise qty_received.
--   A native bill moves stock when it is posted with destination_type = 'warehouse' (acc_post_bill, v05).
--   If both happened for the same order the goods would be counted twice. So a bill made from a purchase order
--   never moves stock: its destination may be empty, a project or an asset, never a warehouse. The database
--   refuses it, on create and on every later edit of the draft, whatever the client sends.
--
-- One live bill per purchase order: a second conversion is refused while a bill for the order exists that is not
-- Reversed or Cancelled. Deleting the draft or reversing the posted bill frees the order again. A retry with the same
-- idempotency key returns the bill already made (replayed), so a double click never makes two.
-- =============================================================================

begin;

alter table acc_bills add column if not exists purchase_order_id uuid references inv_purchase_orders(id);
comment on column acc_bills.purchase_order_id is
  'Inventory purchase order this bill was made from (acc_bill_from_purchase_order). Such a bill never moves stock: the goods arrive through Inventory goods receipts.';

create unique index if not exists idx_acc_bills_live_purchase_order
  on acc_bills (purchase_order_id)
  where purchase_order_id is not null and status not in ('Reversed', 'Cancelled');

create or replace function acc_bills_purchase_order_guard() returns trigger language plpgsql as $$
begin
  if tg_op = 'UPDATE' and old.purchase_order_id is not null and new.purchase_order_id is distinct from old.purchase_order_id then
    raise exception 'ACC:PO_LINK_FIXED';
  end if;
  if new.purchase_order_id is not null and new.destination_type = 'warehouse' then
    raise exception 'ACC:PO_STOCK_VIA_RECEIPT';
  end if;
  return new;
end $$;

drop trigger if exists trg_acc_bills_purchase_order_guard on acc_bills;
create trigger trg_acc_bills_purchase_order_guard
  before insert or update of purchase_order_id, destination_type on acc_bills
  for each row execute function acc_bills_purchase_order_guard();

-- Creates the DRAFT bill for a purchase order through acc_save_bill (same validation, totals, numbering rules and audit)
-- and links it, in one transaction. The order row is locked so two people converting it together cannot both succeed.
create or replace function acc_bill_from_purchase_order(p_purchase_order_id uuid, p_payload jsonb, p_actor uuid default null)
returns jsonb language plpgsql as $$
declare
  v_po inv_purchase_orders%rowtype;
  v_key text := nullif(trim(p_payload->>'idempotency_key'), '');
  v_existing acc_bills%rowtype;
  v_doc jsonb;
  v_bill_id uuid;
begin
  if p_purchase_order_id is null then raise exception 'ACC:PO_NOT_FOUND'; end if;
  if nullif(p_payload->>'id', '') is not null then raise exception 'ACC:PO_NEW_BILL_ONLY'; end if;
  select * into v_po from inv_purchase_orders where id = p_purchase_order_id for update;
  if not found then raise exception 'ACC:PO_NOT_FOUND'; end if;

  -- A retry is answered first, whatever happened to the order since: the bill this key made, if it belongs to this
  -- order; a key that made any other bill is refused and never linked.
  if v_key is not null then
    select * into v_existing from acc_bills where idempotency_key = v_key for update;
    if found then
      if v_existing.purchase_order_id is distinct from p_purchase_order_id then raise exception 'ACC:IDEMPOTENCY_KEY_REUSED'; end if;
      return acc_bill_doc(v_existing.id) || jsonb_build_object('replayed', true);
    end if;
  end if;

  if v_po.status = 'cancelled' then raise exception 'ACC:PO_CANCELLED'; end if;
  -- 'pending' is an order nobody has placed yet (Inventory: pending -> ordered -> partial -> received).
  if v_po.status not in ('ordered', 'partial', 'received') then raise exception 'ACC:PO_NOT_ORDERED'; end if;
  if nullif(p_payload->>'destination_type', '') = 'warehouse' then raise exception 'ACC:PO_STOCK_VIA_RECEIPT'; end if;

  if exists (select 1 from acc_bills where purchase_order_id = p_purchase_order_id and status not in ('Reversed', 'Cancelled')) then
    raise exception 'ACC:PO_ALREADY_INVOICED';
  end if;

  -- Every line that names an Inventory item must name an item of this order. Lines without an item (freight, charges)
  -- are allowed; prices, quantities and VAT stay editable because the supplier invoice may differ from the order.
  if exists (
    select 1 from jsonb_array_elements(coalesce(p_payload->'lines', '[]'::jsonb)) l
     where (nullif(l->>'inv_product_id', '') is not null
            and not exists (select 1 from inv_purchase_order_items i where i.po_id = p_purchase_order_id and i.product_id = nullif(l->>'inv_product_id', '')::uuid))
        or (nullif(l->>'inv_material_id', '') is not null
            and not exists (select 1 from inv_purchase_order_items i where i.po_id = p_purchase_order_id and i.material_id = nullif(l->>'inv_material_id', '')::uuid))
  ) then
    raise exception 'ACC:PO_ITEM_NOT_ON_ORDER';
  end if;

  v_doc := acc_save_bill(p_payload, p_actor);
  v_bill_id := (v_doc->'bill'->>'id')::uuid;
  if coalesce((v_doc->>'replayed')::boolean, false) then
    -- The key was used for a bill that is not linked to this order: never attach someone else's bill.
    if (select purchase_order_id from acc_bills where id = v_bill_id) is distinct from p_purchase_order_id then
      raise exception 'ACC:IDEMPOTENCY_KEY_REUSED';
    end if;
    return v_doc;
  end if;

  update acc_bills set purchase_order_id = p_purchase_order_id where id = v_bill_id;
  insert into acc_document_audit (doc_type, doc_id, action, actor, detail)
  values ('bill', v_bill_id, 'from_purchase_order', p_actor,
          jsonb_build_object('purchase_order_id', p_purchase_order_id, 'po_number', v_po.po_number));
  return acc_bill_doc(v_bill_id);
end $$;

commit;

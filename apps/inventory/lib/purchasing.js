'use strict';

/* Purchase orders of the Inventory app (inv_purchase_orders, inv_purchase_order_items).

   What was wrong before (read from the code against supabase/inv-schema-v01-initial.sql):
     - create and edit wrote `delivery_address`, a column inv_purchase_orders does not have, so every purchase order
       failed with "Could not create purchase order";
     - "send" wrote `ordered_at`, another column that does not exist, did not look at the error and answered "ok"
       while the order stayed pending;
     - the supplier offered by the Suppliers list comes from the shared master (qt_suppliers) and was rejected by the
       foreign key to inv_suppliers (see lib/supplierMaster.js);
     - an edit deleted the old lines before it knew the new ones were valid, and the delete and the insert were two
       separate calls: a failure between them left an order without lines.
   Create and edit now run in the database function inv_save_purchase_order (supabase/inv-schema-v13-stock-
   transactions.sql): one transaction, the header and all lines together, an edit only while the order is pending and
   under its row lock, and a retried create with the same idempotency key returns the first order. Send and cancel are
   one conditional UPDATE each, so they cannot overtake a goods receipt that changes the status at the same moment.
   A purchase order moves no stock. Stock arrives with a goods receipt, which also moves the order to
   partial / received in the same transaction (inv_post_goods_receipt). */

const { isUuid, round4, NOT_A_STOCK_ITEM } = require('./stockLedger');
const { ensureLocalSupplier } = require('./supplierMaster');
const { callInv, actorOf } = require('./stockTransactions');

const reply = (status, body) => ({ status, body });
const bad = error => reply(400, { error });
function failed(error, message) {
  console.error('[purchase-orders]', error && error.code, error && error.message);
  return reply(500, { error: message });
}
const text = value => { const s = String(value == null ? '' : value).trim(); return s || null; };
const blank = value => value === undefined || value === null || String(value).trim() === '';

/* inv_purchase_orders has no column for these. The old route wrote them (and failed); the first rewrite dropped them
   without a word. A non-empty value is now refused so the user knows it was not stored. */
const UNSUPPORTED = { delivery_address: 'A delivery address cannot be stored on a purchase order (there is no such field). Put it in the notes.' };
function unsupported(b) {
  for (const [key, message] of Object.entries(UNSUPPORTED)) if (!blank(b[key])) return bad(message);
  return null;
}

/* A line is a product, a material, or a free-text description (a service, an item not yet in the master). Shape only:
   the database function checks that the item exists. */
function shapeOrderLines(items) {
  if (!Array.isArray(items) || items.length === 0) return { response: bad('At least one item is required.') };
  const lines = [];
  for (const item of items) {
    const productId = (item && item.product_id) || null;
    const materialId = (item && item.material_id) || null;
    if (productId && materialId) return { response: bad('A line cannot be both a product and a material.') };
    if ((productId || materialId) && !isUuid(String(productId || materialId))) return { response: bad(NOT_A_STOCK_ITEM) };
    if (!productId && !materialId && !text(item && item.description)) return { response: bad('Each line needs an item or a description.') };
    const qty = round4(item.qty_ordered);
    if (!Number.isFinite(qty) || qty <= 0) return { response: bad('Each item needs a positive quantity.') };
    const unitCost = blank(item.unit_cost) ? 0 : Number(item.unit_cost);
    if (!Number.isFinite(unitCost) || unitCost < 0) return { response: bad('Unit cost cannot be negative.') };
    lines.push({ product_id: productId ? String(productId) : null, material_id: materialId ? String(materialId) : null, description: text(item.description), qty_ordered: qty, unit_cost: unitCost });
  }
  return { lines };
}

const orderTotal = lines => Math.round(lines.reduce((sum, l) => sum + l.qty_ordered * l.unit_cost, 0) * 100) / 100;

async function localSupplier(sb, id) {
  const supplier = await ensureLocalSupplier(sb, id);
  if (supplier.failure) return { response: failed(supplier.failure, 'Could not read the supplier.') };
  if (supplier.problem) return { response: bad(supplier.problem) };
  return { supplierId: supplier.supplierId };
}

async function createPurchaseOrder(sb, session, body, { idempotencyKey = null } = {}) {
  const b = body || {};
  if (!b.supplier_id) return bad('Supplier is required.');
  const refused = unsupported(b);
  if (refused) return refused;
  const shaped = shapeOrderLines(b.items);
  if (shaped.response) return shaped.response;
  if (b.pr_id && !isUuid(String(b.pr_id))) return bad('Purchase request not found.');
  const supplier = await localSupplier(sb, b.supplier_id);
  if (supplier.response) return supplier.response;

  const call = await callInv(sb, 'purchase-orders', 'inv_save_purchase_order', {
    p_payload: {
      supplier_id: supplier.supplierId, po_number: text(b.po_number), pr_id: b.pr_id || null, currency: text(b.currency) || 'SAR',
      expected_delivery: blank(b.expected_delivery) ? null : String(b.expected_delivery), notes: text(b.notes), items: shaped.lines,
    },
    p_actor: actorOf(session), p_idempotency_key: idempotencyKey,
  }, 'Could not create purchase order.');
  if (call.response) return call.response;
  const { replayed, ...order } = call.data;
  return reply(replayed ? 200 : 201, { order, replayed: !!replayed });
}

/* action 'send' (pending -> ordered) and 'cancel' need the approve permission (canApprove, decided by the route).
   Without an action: edit a pending order (inv_save_purchase_order, one transaction under the order's row lock). */
async function updatePurchaseOrder(sb, session, id, body, { canApprove = false } = {}) {
  const b = body || {};
  if (!isUuid(String(id || ''))) return reply(404, { error: 'Purchase order not found.' });

  if (b.action === 'send' || b.action === 'cancel') {
    if (!canApprove) return reply(403, { error: 'Approve permission required.' });
    const from = b.action === 'send' ? ['pending'] : ['pending', 'ordered'];
    /* One statement: the status changes only while it is still one the action allows, so a receipt posted at the same
       moment (which locks the order and moves it to partial) cannot be overtaken. */
    const { data: changed, error } = await sb.from('inv_purchase_orders')
      .update({ status: b.action === 'send' ? 'ordered' : 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', id).in('status', from).select('id');
    if (error) return failed(error, 'Could not update purchase order.');
    if (changed && changed.length) return reply(200, { ok: true });
    const { data: po, error: readError } = await sb.from('inv_purchase_orders').select('id, status').eq('id', id).maybeSingle();
    if (readError) return failed(readError, 'Could not update purchase order.');
    if (!po) return reply(404, { error: 'Purchase order not found.' });
    if (b.action === 'send') return reply(409, { error: 'Only a pending order can be sent.' });
    return reply(409, { error: po.status === 'cancelled' ? 'This order is already cancelled.' : 'Goods were already received against this order; it cannot be cancelled.' });
  }

  const refused = unsupported(b);
  if (refused) return refused;
  const payload = { id: String(id) };
  if (b.supplier_id !== undefined) {
    const supplier = await localSupplier(sb, b.supplier_id);
    if (supplier.response) return supplier.response;
    payload.supplier_id = supplier.supplierId;
  }
  if (b.expected_delivery !== undefined) payload.expected_delivery = blank(b.expected_delivery) ? null : String(b.expected_delivery);
  if (b.notes !== undefined) payload.notes = text(b.notes);
  if (b.currency !== undefined) payload.currency = text(b.currency) || 'SAR';
  if (b.items !== undefined) {
    const shaped = shapeOrderLines(b.items);
    if (shaped.response) return shaped.response;
    payload.items = shaped.lines;
  }
  const call = await callInv(sb, 'purchase-orders', 'inv_save_purchase_order', { p_payload: payload, p_actor: actorOf(session), p_idempotency_key: null }, 'Could not update purchase order.');
  if (call.response) return call.response;
  const { replayed, ...order } = call.data;
  return reply(200, { ok: true, order });
}

/* An order goods were received against is history: it is cancelled, never deleted. The foreign key from
   inv_goods_receipts also refuses the delete if a receipt is posted at the same moment. */
async function deletePurchaseOrder(sb, id) {
  if (!isUuid(String(id || ''))) return reply(404, { error: 'Purchase order not found.' });
  const { data: po, error } = await sb.from('inv_purchase_orders').select('id, status').eq('id', id).maybeSingle();
  if (error) return failed(error, 'Could not load purchase order.');
  if (!po) return reply(404, { error: 'Purchase order not found.' });
  const { data: receipts, error: receiptsError } = await sb.from('inv_goods_receipts').select('id').eq('po_id', id).limit(1);
  if (receiptsError) return failed(receiptsError, 'Could not load purchase order.');
  if ((receipts || []).length > 0 || ['partial', 'received'].includes(po.status)) return reply(409, { error: 'Goods were received against this order; it cannot be deleted.' });
  const { error: deleteError } = await sb.from('inv_purchase_orders').delete().eq('id', id);   // the lines go with it (on delete cascade)
  if (deleteError) {
    if (deleteError.code === '23503') return reply(409, { error: 'Goods were received against this order; it cannot be deleted.' });
    return failed(deleteError, 'Could not delete purchase order.');
  }
  return reply(200, { ok: true });
}

module.exports = { createPurchaseOrder, updatePurchaseOrder, deletePurchaseOrder, orderTotal, shapeOrderLines, UNSUPPORTED };

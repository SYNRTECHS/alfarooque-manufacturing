'use strict';

/* The stock documents of the Inventory app: quantity adjustment, goods receipt (SmartLife "stock supply order"),
   goods issue ("stock exchange order"), warehouse transfer and reservation. Each function takes the Supabase client,
   the session, the request body and { idempotencyKey } and returns { status, body } for the route to send.

   The stock itself moves only inside the database functions of supabase/inv-schema-v13-stock-transactions.sql: each
   document is ONE transaction that locks the stock rows it changes, so a document is posted completely or not at all,
   two documents at the same moment cannot overwrite each other's quantity, reserved stock cannot be taken by an
   issue, an adjustment or a receipt deletion, and a retried request with the same idempotency key returns the first
   document instead of moving the stock again. (Before v13 this file read and wrote one row at a time through the
   Supabase client, which cannot open a transaction; see the header of v13 for what that allowed.)

   This file only checks the shape of the request first, so the common mistakes get a precise message without a
   database round trip, and keeps the shared-supplier reference row (lib/supplierMaster.js). Everything else, and the
   final word on every rule, is in the database. lib/stockTransactions.db.test.js runs these functions against a real
   Postgres (PGlite) with the migrations applied. */

const { isUuid, round4, NOT_A_STOCK_ITEM, NOT_A_LOCAL_WAREHOUSE } = require('./stockLedger');
const { ensureLocalSupplier } = require('./supplierMaster');
const { callInv, actorOf } = require('./stockTransactions');

const reply = (status, body) => ({ status, body });
const bad = error => reply(400, { error });
const text = value => { const s = String(value == null ? '' : value).trim(); return s || null; };
const blank = value => value === undefined || value === null || value === '';

function checkWarehouseId(id, missing = 'Warehouse is required.') {
  if (!id) return missing;
  if (!isUuid(String(id))) return NOT_A_LOCAL_WAREHOUSE;
  return null;
}

/* One item reference: exactly one of product_id / material_id, and an id of this app's own item master. */
function checkItemRef(line) {
  const productId = (line && line.product_id) || null;
  const materialId = (line && line.material_id) || null;
  if (!productId && !materialId) return { problem: 'Each line needs a product or a material.' };
  if (productId && materialId) return { problem: 'A line cannot be both a product and a material.' };
  if (!isUuid(String(productId || materialId))) return { problem: NOT_A_STOCK_ITEM };
  return { product_id: productId ? String(productId) : null, material_id: materialId ? String(materialId) : null };
}

/* Shape of the document lines. Returns { lines } (normalised for the database function) or { response }. */
function shapeLines(items, quantityKey, { cost = true, location = false, poLine = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) return { response: bad('At least one item is required.') };
  const lines = [];
  for (const item of items) {
    const ref = checkItemRef(item);
    if (ref.problem) return { response: bad(ref.problem) };
    const qty = round4(item && item[quantityKey]);
    if (!Number.isFinite(qty) || qty <= 0) return { response: bad('Each item needs a positive quantity.') };
    const line = { product_id: ref.product_id, material_id: ref.material_id, [quantityKey]: qty };
    if (cost && !blank(item.unit_cost)) {
      const unitCost = Number(item.unit_cost);
      if (!Number.isFinite(unitCost) || unitCost < 0) return { response: bad('Unit cost cannot be negative.') };
      line.unit_cost = unitCost;
    }
    if (location && !blank(item.location_id)) {
      if (!isUuid(String(item.location_id))) return { response: bad('The storage location is not a location of this warehouse.') };
      line.location_id = String(item.location_id);
    }
    if (poLine && !blank(item.po_item_id)) {
      if (!isUuid(String(item.po_item_id))) return { response: bad('A line refers to a purchase order line that does not belong to this purchase order.') };
      line.po_item_id = String(item.po_item_id);
    }
    lines.push(line);
  }
  return { lines };
}

const dateOrNull = value => (blank(value) ? null : String(value));

/* ── Quantity adjustment ──────────────────────────────────────────────────── */
async function postAdjustment(sb, session, body, { idempotencyKey = null } = {}) {
  const b = body || {};
  const whProblem = checkWarehouseId(b.warehouse_id);
  if (whProblem) return bad(whProblem);
  if (!b.product_id && !b.material_id) return bad('Product or material is required.');
  const ref = checkItemRef(b);
  if (ref.problem) return bad(ref.problem);
  const qty = round4(b.qty_adjustment);
  if (!Number.isFinite(qty) || qty === 0) return bad('Adjustment quantity is required.');
  let cost = null;
  if (!blank(b.cost)) {
    cost = Number(b.cost);
    if (!Number.isFinite(cost) || cost < 0) return bad('Unit cost cannot be negative.');
  }
  if (!blank(b.location_id) && !isUuid(String(b.location_id))) return bad('The storage location is not a location of this warehouse.');

  const call = await callInv(sb, 'stock/adjust', 'inv_post_adjustment', {
    p_payload: {
      warehouse_id: String(b.warehouse_id), product_id: ref.product_id, material_id: ref.material_id, qty_adjustment: qty, cost,
      location_id: blank(b.location_id) ? null : String(b.location_id), reference: text(b.reference), notes: text(b.notes),
    },
    p_actor: actorOf(session), p_idempotency_key: idempotencyKey,
  }, 'Could not save the adjustment.');
  if (call.response) return call.response;
  return reply(200, { ok: true, qty_on_hand: Number(call.data.qty_on_hand), adjustment: call.data.adjustment, replayed: !!call.data.replayed });
}

/* ── Goods receipt ────────────────────────────────────────────────────────── */
async function postGoodsReceipt(sb, session, body, { idempotencyKey = null } = {}) {
  const scope = 'goods-receipts';
  const b = body || {};
  if (!b.supplier_id) return bad('Supplier is required.');
  const whProblem = checkWarehouseId(b.warehouse_id);
  if (whProblem) return bad(whProblem);
  const shaped = shapeLines(b.items, 'qty_received', { location: true, poLine: true });
  if (shaped.response) return shaped.response;
  if (!blank(b.po_id) && !isUuid(String(b.po_id))) return bad('Purchase order not found.');
  if (blank(b.po_id) && shaped.lines.some(l => l.po_item_id)) return bad('A line refers to a purchase order line that does not belong to this purchase order.');

  /* A supplier of the shared master needs its reference row in inv_suppliers for the foreign key. Writing it is
     idempotent (same id, refreshed from the master), so it is harmless if the receipt is then refused. */
  const supplier = await ensureLocalSupplier(sb, b.supplier_id);
  if (supplier.failure) {
    console.error(`[${scope}]`, supplier.failure.message);
    return reply(500, { error: 'Could not read the supplier.' });
  }
  if (supplier.problem) return bad(supplier.problem);

  const call = await callInv(sb, scope, 'inv_post_goods_receipt', {
    p_payload: {
      supplier_id: supplier.supplierId, warehouse_id: String(b.warehouse_id), po_id: blank(b.po_id) ? null : String(b.po_id),
      gr_number: text(b.gr_number), receipt_date: dateOrNull(b.receipt_date), delivery_note: text(b.delivery_note),
      invoice_number: text(b.invoice_number), notes: text(b.notes), items: shaped.lines,
    },
    p_actor: actorOf(session), p_idempotency_key: idempotencyKey,
  }, 'Could not create goods receipt.');
  if (call.response) return call.response;
  const { replayed, ...receipt } = call.data;
  return reply(replayed ? 200 : 201, { receipt, replayed: !!replayed });
}

/* Deleting a receipt takes its stock out again, in one transaction. Refused while part of that stock has left the
   warehouse or is reserved; a second delete (retry, second click) finds no receipt and moves nothing. */
async function deleteGoodsReceipt(sb, session, id) {
  if (!isUuid(String(id || ''))) return reply(404, { error: 'Goods receipt not found.' });
  const call = await callInv(sb, 'goods-receipts/delete', 'inv_delete_goods_receipt', { p_id: String(id), p_actor: actorOf(session) }, 'Could not delete goods receipt.');
  if (call.response) return call.response;
  return reply(200, { ok: true });
}

/* ── Goods issue ──────────────────────────────────────────────────────────── */
const ISSUE_REFERENCE_TYPES = ['project', 'department', 'sales_order', 'other'];

async function postGoodsIssue(sb, session, body, { idempotencyKey = null } = {}) {
  const b = body || {};
  const whProblem = checkWarehouseId(b.warehouse_id);
  if (whProblem) return bad(whProblem);
  if (b.reference_type && !ISSUE_REFERENCE_TYPES.includes(b.reference_type)) return bad('Unknown reference type.');
  if (b.reference_id && !isUuid(String(b.reference_id))) return bad('Unknown reference.');
  const shaped = shapeLines(b.items, 'qty_issued');
  if (shaped.response) return shaped.response;

  const call = await callInv(sb, 'goods-issues', 'inv_post_goods_issue', {
    p_payload: {
      warehouse_id: String(b.warehouse_id), gi_number: text(b.gi_number), issue_date: dateOrNull(b.issue_date), issued_to: text(b.issued_to),
      reference_type: b.reference_type || null, reference_id: b.reference_id || null, notes: text(b.notes), items: shaped.lines,
    },
    p_actor: actorOf(session), p_idempotency_key: idempotencyKey,
  }, 'Could not create goods issue.');
  if (call.response) return call.response;
  const { replayed, ...issue } = call.data;
  return reply(replayed ? 200 : 201, { issue, replayed: !!replayed });
}

/* ── Warehouse transfer ───────────────────────────────────────────────────── */
async function postTransfer(sb, session, body, { idempotencyKey = null } = {}) {
  const b = body || {};
  const fromProblem = checkWarehouseId(b.from_warehouse_id, 'Source warehouse is required.');
  if (fromProblem) return bad(fromProblem);
  const toProblem = checkWarehouseId(b.to_warehouse_id, 'Destination warehouse is required.');
  if (toProblem) return bad(toProblem);
  if (String(b.from_warehouse_id) === String(b.to_warehouse_id)) return bad('Source and destination warehouses must differ.');
  const shaped = shapeLines(b.items, 'qty', { cost: false });
  if (shaped.response) return shaped.response;

  const call = await callInv(sb, 'transfers', 'inv_post_transfer', {
    p_payload: {
      from_warehouse_id: String(b.from_warehouse_id), to_warehouse_id: String(b.to_warehouse_id), transfer_number: text(b.transfer_number),
      transfer_date: dateOrNull(b.transfer_date), notes: text(b.notes), items: shaped.lines,
    },
    p_actor: actorOf(session), p_idempotency_key: idempotencyKey,
  }, 'Could not create transfer.');
  if (call.response) return call.response;
  const { replayed, ...transfer } = call.data;
  return reply(replayed ? 200 : 201, { transfer, replayed: !!replayed });
}

/* ── Reservations ─────────────────────────────────────────────────────────── */
const RESERVATION_REFERENCE_TYPES = ['sales_order', 'project', 'other'];

async function createReservation(sb, session, body, { idempotencyKey = null } = {}) {
  const b = body || {};
  const whProblem = checkWarehouseId(b.warehouse_id);
  if (whProblem) return bad(whProblem);
  if (!b.product_id && !b.material_id) return bad('Product or material is required.');
  const ref = checkItemRef(b);
  if (ref.problem) return bad(ref.problem);
  const qty = round4(b.qty);
  if (!Number.isFinite(qty) || qty <= 0) return bad('Reservation quantity must be positive.');
  const referenceType = b.reference_type || 'other';
  if (!RESERVATION_REFERENCE_TYPES.includes(referenceType)) return bad('Unknown reference type.');
  if (b.reference_id && !isUuid(String(b.reference_id))) return bad('Unknown reference.');

  const call = await callInv(sb, 'reservations', 'inv_create_reservation', {
    p_payload: {
      warehouse_id: String(b.warehouse_id), product_id: ref.product_id, material_id: ref.material_id, qty, reference_type: referenceType,
      reference_id: b.reference_id || null, reference_label: text(b.reference_label), notes: text(b.notes),
    },
    p_actor: actorOf(session), p_idempotency_key: idempotencyKey,
  }, 'Could not create reservation.');
  if (call.response) return call.response;
  return reply(call.data.replayed ? 200 : 201, { reservation: call.data.reservation, replayed: !!call.data.replayed });
}

/* Release or fulfil: the status and the stock change in one transaction under the reservation's row lock. */
async function settleReservation(sb, session, id, action) {
  if (!['release', 'fulfill'].includes(action)) return bad('action must be release or fulfill.');
  if (!isUuid(String(id || ''))) return reply(404, { error: 'Reservation not found.' });
  const call = await callInv(sb, 'reservations/settle', 'inv_settle_reservation', { p_id: String(id), p_action: action, p_actor: actorOf(session) }, 'Could not update the reservation.');
  if (call.response) return call.response;
  return reply(200, { ok: true, reservation: call.data.reservation, replayed: !!call.data.replayed });
}

module.exports = {
  postAdjustment, postGoodsReceipt, deleteGoodsReceipt, postGoodsIssue, postTransfer, createReservation, settleReservation,
  shapeLines, checkItemRef,
};

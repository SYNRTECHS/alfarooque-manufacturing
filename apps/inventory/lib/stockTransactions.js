'use strict';

/* Calls the transactional stock functions of supabase/inv-schema-v13-stock-transactions.sql and turns their refusals
   into answers for the user.

   Every function there runs as one database transaction (PostgREST wraps each RPC call in one), locks the stock rows
   it changes and raises 'INV:<CODE>' (with an optional JSON detail) when it refuses. callInv() maps the code to a
   400 / 404 / 409 answer with a message written here. Database text never reaches the client: anything that is not an
   INV: code is logged server-side and answered with the generic message of the caller. */

const { isUuid, NOT_A_STOCK_ITEM } = require('./stockLedger');

const reply = (status, body) => ({ status, body });

const num = v => (Number.isFinite(Number(v)) ? Number(v) : v);
function parseDetail(error) {
  const raw = error && (error.details || error.detail);
  if (!raw) return {};
  try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? parsed : {}; } catch (_) { return {}; }
}

/* code -> [status, message or (detail, scope) => message]. A scope-specific message wins (see SCOPED). */
const CODES = {
  WAREHOUSE_REQUIRED: [400, 'Warehouse is required.'],
  WAREHOUSE_NOT_FOUND: [400, 'Warehouse not found.'],
  WAREHOUSE_INACTIVE: [400, 'This warehouse is inactive.'],
  ITEM_REQUIRED: [400, 'Each line needs a product or a material (not both).'],
  ITEM_NOT_FOUND: [400, NOT_A_STOCK_ITEM],
  LOCATION_NOT_FOUND: [400, 'The storage location is not a location of this warehouse.'],
  BAD_QUANTITY: [400, 'Each item needs a positive quantity.'],
  BAD_COST: [400, 'Unit cost cannot be negative.'],
  NO_LINES: [400, 'At least one item is required.'],
  LINE_NEEDS_ITEM: [400, 'Each line needs an item or a description.'],
  SAME_WAREHOUSE: [400, 'Source and destination warehouses must differ.'],
  SUPPLIER_REQUIRED: [400, 'Supplier is required.'],
  SUPPLIER_NOT_FOUND: [400, 'Supplier not found or inactive.'],
  BAD_REFERENCE_TYPE: [400, 'Unknown reference type.'],
  BAD_ACTION: [400, 'action must be release or fulfill.'],
  DUPLICATE_NUMBER: [409, 'This document number is already used.'],
  PO_NOT_FOUND: [400, 'Purchase order not found.'],
  PO_NOT_RECEIVABLE: [409, d => `Goods can be received only against an ordered or partially received purchase order${d.status ? ` (this one is ${d.status})` : ''}.`],
  PO_SUPPLIER_MISMATCH: [400, 'The supplier must be the supplier of the purchase order.'],
  PO_LINE_REQUIRED: [400, 'A receipt against a purchase order must name, on every line, the order line it receives.'],
  PO_LINE_MISMATCH: [400, 'A line refers to a purchase order line that does not belong to this purchase order.'],
  PO_ITEM_MISMATCH: [400, 'A line\'s item is not the item of the purchase order line it receives.'],
  PO_NOT_PENDING: [409, 'Cannot edit a processed order.'],
  NOT_FOUND: [404, 'Not found.'],
  NOT_ACTIVE: [409, 'Reservation is not active.'],
  INSUFFICIENT_STOCK: [409, d => `Insufficient stock${d.item ? ` for ${d.item}` : ''} (on hand: ${num(d.on_hand)}).`],
  INSUFFICIENT_AVAILABLE: [409, d => `Insufficient available stock${d.item ? ` for ${d.item}` : ''} (available: ${num(d.available)}). Reserved stock cannot be used.`],
  RESERVED_BELOW_ZERO: [409, 'The reserved quantity of this item is inconsistent. Ask an administrator to check it.'],
  KEY_ALREADY_USED: [409, 'This document was posted and has since been deleted. Reload the page and enter it again if it is still needed.'],
  KEY_REUSED: [409, 'This form was already submitted with different details. Reload the page and enter the document again.'],
  PO_OVER_RECEIPT: [409, d => `More than ordered${d.item ? ` for ${d.item}` : ''}: ordered ${num(d.ordered)}, already received ${num(d.received)}, this receipt ${num(d.incoming)}.`],
  VALUATION_REVERSAL: [409, d => `This receipt cannot be deleted: ${d.item || 'an item'} has been issued since at a different cost, so removing it would leave a negative stock value. Correct the quantity with a stock adjustment instead.`],
};

const SCOPED = {
  'stock/adjust': {
    BAD_QUANTITY: 'Adjustment quantity is required.',
    INSUFFICIENT_STOCK: d => `Cannot remove ${num(d.requested)}: only ${num(d.on_hand)} on hand in this warehouse.`,
    INSUFFICIENT_AVAILABLE: d => `Cannot remove ${num(d.requested)}: only ${num(d.available)} is available in this warehouse (the rest is reserved).`,
  },
  'goods-receipts/delete': {
    NOT_FOUND: 'Goods receipt not found.',
    INSUFFICIENT_STOCK: d => `This receipt cannot be deleted: only ${num(d.on_hand)} of ${d.item || 'an item'} is still on hand in the warehouse. Reverse the later issues or transfers first.`,
    INSUFFICIENT_AVAILABLE: d => `This receipt cannot be deleted: ${d.item || 'an item'} has only ${num(d.available)} available; the rest is reserved. Release the reservations first.`,
  },
  'reservations': { BAD_QUANTITY: 'Reservation quantity must be positive.' },
  'reservations/settle': { NOT_FOUND: 'Reservation not found.' },
  'purchase-orders': { NOT_FOUND: 'Purchase order not found.' },
};

/* Postgres errors that can still reach here although the functions validate first (a race, a value of the wrong
   type). Generic text only. */
const PG = {
  '22P02': [400, 'A value in the request is not valid.'],
  '22007': [400, 'A date in the request is not valid.'],
  '22008': [400, 'A date in the request is not valid.'],
  '23503': [400, 'A referenced record does not exist.'],
  '23505': [409, 'This record already exists.'],
  '23514': [409, 'The change would break a stock rule (quantity below zero).'],
  '40001': [409, 'Another change to the same stock happened at the same moment. Try again.'],
  '40P01': [409, 'Another change to the same stock happened at the same moment. Try again.'],
};

/* { status, body } for a failed call. */
function refusal(scope, error, fallback) {
  const message = String((error && error.message) || '');
  const m = /^INV:([A-Z_]+)/.exec(message);
  if (m && CODES[m[1]]) {
    const detail = parseDetail(error);
    const scoped = SCOPED[scope] && SCOPED[scope][m[1]];
    const text = scoped !== undefined ? scoped : CODES[m[1]][1];
    return reply(CODES[m[1]][0], { error: typeof text === 'function' ? text(detail) : text, code: m[1] });
  }
  console.error(`[${scope}]`, error && error.code, message);
  if (error && PG[error.code]) return reply(PG[error.code][0], { error: PG[error.code][1] });
  return reply(500, { error: fallback });
}

/* { data } on success, { response } otherwise. */
async function callInv(sb, scope, fn, args, fallback) {
  let result;
  try {
    result = await sb.rpc(fn, args);
  } catch (error) {
    console.error(`[${scope}]`, error && error.message);
    return { response: reply(500, { error: fallback }) };
  }
  if (result.error) return { response: refusal(scope, result.error, fallback) };
  return { data: result.data };
}

const actorOf = session => (session && isUuid(String(session.sub || '')) ? String(session.sub) : null);

/* The key a form sends with its POST (header Idempotency-Key, or idempotency_key in the body). Required: without it a
   retried request (timeout, double click) would post the document and move its stock a second time. Every Inventory
   form sends one (lib/idempotencyKey.js); the Projects app writes its reservations itself and does not call these. */
const KEY_RE = /^[A-Za-z0-9._:-]{8,200}$/;
function idempotencyKeyOf(req, body) {
  const header = req && req.headers && typeof req.headers.get === 'function' ? req.headers.get('idempotency-key') : null;
  const raw = header != null && header !== '' ? header : body && body.idempotency_key;
  if (raw === undefined || raw === null || String(raw).trim() === '') return { response: reply(400, { error: 'This request has no Idempotency-Key. Reload the page and submit the form again.', code: 'KEY_REQUIRED' }) };
  const key = String(raw).trim();
  if (!KEY_RE.test(key)) return { response: reply(400, { error: 'Invalid Idempotency-Key (8 to 200 letters, digits, dot, colon, underscore or dash).' }) };
  return { key };
}

module.exports = { CODES, SCOPED, refusal, callInv, actorOf, idempotencyKeyOf, parseDetail };

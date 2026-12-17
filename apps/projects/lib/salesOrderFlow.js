'use strict';

/* Sales order actions (reserve, deliver, invoice, paid, cancel). Each is ONE call to so_transition
   (supabase/inv-schema-v14-sales-order-transitions.sql), which locks the order and does the whole step in one
   transaction through the functions that own each rule: inv_create_reservation / inv_settle_reservation /
   inv_post_adjustment for stock (inv-schema-v13) and acc_save_invoice for the Draft sales invoice (acc-schema-v05).
   Nothing here writes a stock, movement or invoice table. Paid comes only from Accounting (receipts allocated to
   the invoice there). Database text never reaches the client. */

const ACTIONS = { reserve: 'reserve', deliver: 'deliver', invoice: 'invoice', 'mark-paid': 'paid', cancel: 'cancel' };

const MESSAGES = {
  'SO:NOT_FOUND': [404, 'Sales order not found.'],
  'SO:BAD_ACTION': [400, 'Unknown action.'],
  'SO:WRONG_STATUS': [409, 'The order is not in a status that allows this action. Reload the order.'],
  'SO:BAD_QUANTITY': [400, 'Every line needs a quantity above zero.'],
  'SO:NO_LINES': [400, 'The order has no lines to invoice.'],
  'SO:RESERVATION_MISMATCH': [409, 'A line is linked to a reservation that no longer matches it (quantity, item, warehouse or status). Check the reservation in Inventory.'],
  'SO:LINES_LOCKED': [409, 'Lines can only be changed while the order is Draft.'],
  'SO:RESERVATION_MISSING': [409, 'A stock line has no reservation. Cancel and reserve the order again.'],
  'SO:INVOICE_NOT_PAID': [409, 'The invoice is not paid in Accounting yet. Record the receipt there (Receipt voucher, allocated to this invoice); the order then shows Paid.'],
  'SO:INVOICE_DRAFT_OPEN': [409, d => `Delete the draft invoice ${d} in Accounting first, then cancel the order.`],
  'SO:INVOICE_POSTED': [409, d => `Invoice ${d} is posted. Reverse it in Accounting (or issue a credit note) first, then cancel the order.`],
  'INV:INSUFFICIENT_AVAILABLE': [409, 'Not enough available stock for one of the lines (the rest is reserved).'],
  'INV:INSUFFICIENT_STOCK': [409, 'Not enough stock for one of the lines.'],
  'INV:WAREHOUSE_INACTIVE': [409, 'The warehouse of one of the lines is inactive.'],
  'INV:WAREHOUSE_NOT_FOUND': [409, 'The warehouse of one of the lines was not found.'],
  'INV:ITEM_NOT_FOUND': [409, 'An item of one of the lines is not in the Inventory item master.'],
  'INV:NOT_ACTIVE': [409, 'A reservation of this order is no longer active. Reload the order.'],
  'ACC:CUSTOMER_REQUIRED': [400, 'The order needs a customer name before it can be invoiced.'],
  'ACC:NO_LINES': [400, 'The order has no lines to invoice.'],
};

class FlowError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function refusal(error) {
  const text = String((error && error.message) || '');
  const m = /^((?:SO|INV|ACC):[A-Z_]+)(?::[a-z_]+)?$/.exec(text);
  const hit = m && error.code === 'P0001' ? MESSAGES[m[1]] : null;
  if (hit) {
    const detail = typeof error.details === 'string' && error.details.length < 60 ? error.details : '';
    return new FlowError(hit[0], typeof hit[1] === 'function' ? hit[1](detail) : hit[1]);
  }
  console.error('[sales-order]', error && error.code, text);
  return new FlowError(500, 'The action could not be completed. Nothing was changed.');
}

const isUuid = v => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v || ''));

async function transition(sb, id, action, session) {
  if (!isUuid(id)) throw new FlowError(404, 'Sales order not found.');
  const step = ACTIONS[action];
  if (!step) throw new FlowError(400, 'Unknown action.');
  const { data, error } = await sb.rpc('so_transition', { p_id: id, p_action: step, p_actor: session && isUuid(session.sub) ? session.sub : null });
  if (error) throw refusal(error);
  return data;
}

module.exports = { transition, refusal, FlowError, ACTIONS, MESSAGES };

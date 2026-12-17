'use strict';

/* GET: what the Add Purchase Invoice page is filled with when it is opened from an Inventory purchase order
   (/purchase-invoices/new?po=<id>): supplier, lines, received quantities and the bill already made from the order.
   Read-only, View on Purchases. The bill itself is created by POST /api/bills with purchase_order_id
   (lib/billFromPurchaseOrder.js, supabase/acc-schema-v26-bill-from-purchase-order.sql). */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { errorResponse } = require('@/lib/nativeDocuments');
const { read } = require('@/lib/billFromPurchaseOrder');

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  try {
    return json(await read(getDb(), params.poId));
  } catch (error) { return errorResponse(json, error); }
}

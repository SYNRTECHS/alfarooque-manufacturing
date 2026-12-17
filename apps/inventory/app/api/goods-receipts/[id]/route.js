'use strict';

const { getDb } = require('@/lib/db');
const { json, send, requireDelete, requireAction } = require('@/lib/http');
const { deleteGoodsReceipt } = require('@/lib/stockDocuments');

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { data, error } = await sb.from('inv_goods_receipts')
    .select('*, inv_suppliers(name), inv_warehouses(name), inv_goods_receipt_items(*, inv_products(name, sku), inv_materials(name, material_code))')
    .eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load goods receipt.' }, 500);
  if (!data) return json({ error: 'Goods receipt not found.' }, 404);
  return json({ receipt: data });
}

/* Deleting a receipt takes its stock out again (lib/stockDocuments.js). It is refused when part of that stock has
   already been issued or transferred. */
export async function DELETE(req, { params }) {
  const { response, session } = await requireDelete(req);
  if (response) return response;
  return send(await deleteGoodsReceipt(getDb(), session, params.id));
}

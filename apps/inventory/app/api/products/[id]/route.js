'use strict';

/* No more fallback onto the top-level `products` table here — that was
   the public marketing website's catalog, not any ERP source (see
   route.js in the parent folder for the full explanation). SmartLife-
   sourced rows are shown read-only straight from the list response (the
   browser already has the full row); this route only ever serves
   inv_products, so a SmartLife-sourced id simply won't be found here and
   is treated as read-only/not-locally-editable rather than silently
   matching zero rows in the wrong table. */

const { getDb } = require('@/lib/db');
const { json, send, requireDelete, requireAction, deactivationAllowed } = require('@/lib/http');
const { updateProduct, deactivateProduct } = require('@/lib/masterData');

export async function GET(req, { params }) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const { data, error } = await sb.from('inv_products')
    .select('*, inv_categories(name), inv_subcategories(name), inv_brands(name), inv_units(name, symbol)')
    .eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load product.' }, 500);
  if (!data) return json({ error: 'Product not found in the local catalog. SmartLife-sourced products are viewed from the list.' }, 404);

  const { data: stock } = await sb.from('inv_stock')
    .select('qty_on_hand, qty_reserved, avg_cost, last_cost, inv_warehouses(name), inv_locations(name)')
    .eq('product_id', params.id);

  return json({ product: { ...data, source_table: 'inv_products', read_only: false }, stock: stock || [] });
}

/* Edit, deactivate and reactivate ({ is_active: true }) live in lib/masterData.js. Only the keys present in the
   body change. */
export async function PUT(req, { params }) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  /* is_active: false through an edit is a deactivation: it needs the delete permission, like DELETE. */
  return send(await updateProduct(getDb(), params.id, body, { canDeactivate: await deactivationAllowed(req, session, body) }));
}

export async function DELETE(req, { params }) {
  const { response } = await requireDelete(req);
  if (response) return response;
  return send(await deactivateProduct(getDb(), params.id));
}

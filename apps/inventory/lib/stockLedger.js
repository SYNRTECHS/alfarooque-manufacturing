'use strict';

/* Shared helpers for the Inventory item master and warehouses: the uuid check and the read-only lookups other lib/
   files use (lib/masterData.js, lib/supplierMaster.js, lib/purchasing.js).

   Stock no longer moves here. Until 2026-12-17 this file held moveStock(), which read inv_stock, wrote it, wrote the
   movement and resynced the total in four separate client calls: not atomic, and two requests at the same moment could
   overwrite each other. Every stock change now happens inside one database transaction, in the functions of
   supabase/inv-schema-v13-stock-transactions.sql (inv_stock_apply and the document functions), called through
   lib/stockTransactions.js. lib/stockSync.js is kept unchanged for any caller outside these documents. */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === 'string' && UUID_RE.test(value);
const round4 = n => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;

const NOT_A_STOCK_ITEM = 'This item is not in the Inventory item master (it is shown from the SmartLife copy or from QuotePro), so it has no stock record. Add it as an Inventory product first.';
const NOT_A_LOCAL_WAREHOUSE = 'This warehouse is not in the Inventory warehouse list (it is shown from the SmartLife copy). Add it under Warehouses first.';

/* { warehouse } when the id is a warehouse of this app, { problem } for a message the user can act on,
   { failure } when the database could not be read. */
async function findWarehouse(sb, id) {
  if (!id) return { problem: 'Warehouse is required.' };
  if (!isUuid(String(id))) return { problem: NOT_A_LOCAL_WAREHOUSE };
  const { data, error } = await sb.from('inv_warehouses').select('id, name, is_active').eq('id', id).maybeSingle();
  if (error) return { failure: error };
  if (!data) return { problem: 'Warehouse not found.' };
  if (data.is_active === false) return { problem: 'This warehouse is inactive.' };
  return { warehouse: data };
}

/* A document line names exactly one product or one material of this app's own item master. */
async function findItem(sb, line) {
  const productId = (line && line.product_id) || null;
  const materialId = (line && line.material_id) || null;
  if (!productId && !materialId) return { problem: 'Each line needs a product or a material.' };
  if (productId && materialId) return { problem: 'A line cannot be both a product and a material.' };
  if (!isUuid(String(productId || materialId))) return { problem: NOT_A_STOCK_ITEM };
  const { data, error } = await sb.from(productId ? 'inv_products' : 'inv_materials').select('id, name').eq('id', productId || materialId).maybeSingle();
  if (error) return { failure: error };
  if (!data) return { problem: NOT_A_STOCK_ITEM };
  return { productId: productId ? String(productId) : null, materialId: materialId ? String(materialId) : null, name: data.name, key: (productId ? 'p:' : 'm:') + (productId || materialId) };
}

module.exports = { UUID_RE, isUuid, round4, NOT_A_STOCK_ITEM, NOT_A_LOCAL_WAREHOUSE, findWarehouse, findItem };

'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { readLowStock } = require('@/lib/lowStock');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const sb = getDb();
  const url = new URL(req.url);
  const limit = Math.min(100, parseInt(url.searchParams.get('limit') || '50', 10));

  /* Column-to-column comparison is not something PostgREST can do; see lib/lowStock.js. */
  const [products, materials] = await Promise.all([
    readLowStock(sb, 'inv_products', 'sku', limit),
    readLowStock(sb, 'inv_materials', 'material_code', limit),
  ]);
  if (products.error || materials.error) {
    console.error('[alerts] failed:', (products.error || materials.error).message);
    return json({ error: 'Could not load alerts.' }, 500);
  }
  const lowProducts = products.items;
  const lowMaterials = materials.items;

  const alerts = [
    ...(lowProducts || []).map(p => ({
      type: 'low_stock_product', id: p.id, name: p.name, code: p.sku,
      qty_on_hand: p.qty_on_hand, min_stock_qty: p.min_stock_qty,
      href: '/products/' + p.id,
    })),
    ...(lowMaterials || []).map(m => ({
      type: 'low_stock_material', id: m.id, name: m.name, code: m.material_code,
      qty_on_hand: m.qty_on_hand, min_stock_qty: m.min_stock_qty,
      href: '/materials/' + m.id,
    })),
  ];

  return json({ alerts });
}

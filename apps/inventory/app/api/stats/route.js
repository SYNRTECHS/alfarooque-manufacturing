'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { readLowStock } = require('@/lib/lowStock');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  try {
    return await buildStats(getDb());
  } catch (error) {
    console.error('[stats] failed:', error && error.message);
    return json({ error: 'Could not load dashboard statistics.' }, 500);
  }
}

async function buildStats(sb) {
  const [
    { count: totalProducts },
    { count: totalMaterials },
    { count: pendingPRs },
    { count: pendingPOs },
    { data: stockRows },
    { data: recentMovements },
    { data: recentReceipts },
    lowProducts,
    lowMaterials,
  ] = await Promise.all([
    sb.from('inv_products').select('id', { count: 'exact', head: true }).eq('is_active', true),
    sb.from('inv_materials').select('id', { count: 'exact', head: true }).eq('is_active', true),
    sb.from('inv_purchase_requests').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
    sb.from('inv_purchase_orders').select('id', { count: 'exact', head: true }).in('status', ['pending', 'ordered']),
    sb.from('inv_stock').select('qty_on_hand, avg_cost'),
    sb.from('inv_stock_movements').select('*, inv_products(name), inv_materials(name)')
      .order('created_at', { ascending: false }).limit(5),
    sb.from('inv_goods_receipts').select('*, inv_suppliers(name)')
      .order('receipt_date', { ascending: false }).limit(5),
    /* Column-to-column comparison is not something PostgREST can do; see lib/lowStock.js. */
    readLowStock(sb, 'inv_products', 'sku', 10),
    readLowStock(sb, 'inv_materials', 'material_code', 10),
  ]);
  if (lowProducts.error || lowMaterials.error) throw (lowProducts.error || lowMaterials.error);

  const stockValue = (stockRows || []).reduce((sum, r) => sum + Number(r.qty_on_hand || 0) * Number(r.avg_cost || 0), 0);
  const outOfStock = (stockRows || []).filter(r => Number(r.qty_on_hand || 0) <= 0).length;
  const lowStockItems = [...lowProducts.items, ...lowMaterials.items];
  const lowStockCount = lowProducts.total + lowMaterials.total;

  const { data: warehouseStock } = await sb.from('inv_stock')
    .select('qty_on_hand, inv_warehouses(name)')
    .not('inv_warehouses', 'is', null);
  const byWarehouse = {};
  for (const r of warehouseStock || []) {
    const name = r.inv_warehouses?.name || 'Unknown';
    byWarehouse[name] = (byWarehouse[name] || 0) + Number(r.qty_on_hand || 0);
  }
  const stockByWarehouse = Object.entries(byWarehouse).map(([name, qty]) => ({ name, qty }));

  const { data: topProductRows } = await sb.from('inv_stock')
    .select('qty_on_hand, avg_cost, inv_products(name)')
    .not('inv_products', 'is', null)
    .order('avg_cost', { ascending: false })
    .limit(5);
  const topProducts = (topProductRows || []).map(r => ({
    name: r.inv_products?.name || 'Unknown',
    value: Number(r.qty_on_hand || 0) * Number(r.avg_cost || 0),
  }));

  let productCount = totalProducts || 0;
  let materialCount = totalMaterials || 0;
  if (!productCount || !materialCount) {
    /* While inv_products is empty the Products page lists the stored SmartLife copy (crm_record_mappings), so the
       card counts the same rows. It used to count the top-level `products` table, which is the public marketing
       website's showcase and has nothing to do with stock. */
    const [legacyProducts, legacyMaterials] = await Promise.all([
      sb.from('crm_record_mappings').select('source_record_id', { count: 'exact', head: true })
        .eq('tenant_id', 'alfarooque').eq('source_system', 'smartlife').eq('entity_type', 'products'),
      sb.from('qt_materials').select('id', { count: 'exact', head: true }).is('deleted_at', null),
    ]);
    if (!productCount) productCount = legacyProducts.count || 0;
    if (!materialCount) materialCount = legacyMaterials.count || 0;
  }

  return json({
    totalProducts: productCount,
    totalMaterials: materialCount,
    stockValue,
    lowStockCount,
    outOfStock,
    pendingPRs: pendingPRs || 0,
    pendingPOs: pendingPOs || 0,
    recentMovements: recentMovements || [],
    recentReceipts: recentReceipts || [],
    lowStockItems,
    stockByWarehouse,
    topProducts,
  });
}

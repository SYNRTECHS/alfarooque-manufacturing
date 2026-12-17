'use strict';

/* Items at or below their minimum stock.

   The dashboard and the alerts route asked PostgREST for .filter('qty_on_hand', 'lte', 'min_stock_qty'). PostgREST
   compares a column with a VALUE, never with another column, so the database was asked whether a number is lower than
   the text "min_stock_qty", answered with an error, and the routes read "no rows": the low-stock card and the alert
   list were always empty. The comparison is done here instead.

   An item counts only when a minimum is configured (min_stock_qty > 0). With no minimum set there is no threshold to
   be below; such items are "not configured", not "low". */

const PAGE = 1000;

/* Pure: rows -> the low ones, lowest cover first. */
function pickLowStock(rows) {
  return (rows || [])
    .filter(r => Number(r.min_stock_qty) > 0 && Number(r.qty_on_hand || 0) <= Number(r.min_stock_qty))
    .sort((a, b) => (Number(a.qty_on_hand || 0) / Number(a.min_stock_qty)) - (Number(b.qty_on_hand || 0) / Number(b.min_stock_qty)));
}

/* table: 'inv_products' (code column sku) or 'inv_materials' (material_code).
   Returns { items, total } with at most `limit` items, or { error }. */
async function readLowStock(sb, table, codeColumn, limit = 50) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await sb.from(table).select(`id, name, ${codeColumn}, qty_on_hand, min_stock_qty`)
      .eq('is_active', true).gt('min_stock_qty', 0).order('id', { ascending: true }).range(offset, offset + PAGE - 1);
    if (error) {
      if (offset > 0 && error.code === 'PGRST103') break;
      return { error };
    }
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  const low = pickLowStock(rows);
  return { items: low.slice(0, limit), total: low.length };
}

module.exports = { pickLowStock, readLowStock };

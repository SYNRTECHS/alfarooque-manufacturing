'use strict';

/* Inventory KPI aggregation over the central synchronized SmartLife products snapshot
   (crm_record_mappings, written by the one central sync job). It never logs in to SmartERP:
   the previous version walked the live products endpoint on every page load and every 60 s
   poll, and failed outright on this deployment, which holds no SmartERP credentials. Counts and
   sums are computed server-side so the browser is not shipped every product row. Freshness is
   the last successful sync, returned as `lastSyncedAt`. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { readAllSmartErpSnapshot } = require('@/lib/smartlife');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  let records; let lastSyncedAt;
  try {
    ({ records, lastSyncedAt } = await readAllSmartErpSnapshot(getDb(), 'products'));
  } catch (error) {
    console.error('[inventory-summary] snapshot read failed:', error && error.message);
    return json({ error: 'Could not read the synchronized product data. Please retry.' }, 500);
  }

  const withStock = records.filter(r => Number(r.quantity) > 0);
  const outOfStock = records.filter(r => Number(r.quantity) <= 0);
  /* alert_quantity is a real field but only set (non-zero) on some products — "low stock" is
     only computable for those; everything else has no real threshold to compare against. */
  const withThreshold = records.filter(r => Number(r.alert_quantity) > 0);
  const lowStock = withThreshold.filter(r => Number(r.quantity) > 0 && Number(r.quantity) <= Number(r.alert_quantity));
  const totalQuantity = records.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0);

  const categories = [...new Set(records.map(r => String(r.category || '').trim()).filter(Boolean))].sort();
  const units = [...new Set(records.map(r => r.unit).filter(Boolean))];

  return json({
    totalProducts: records.length,
    withStock: withStock.length,
    outOfStock: outOfStock.length,
    withThreshold: withThreshold.length,
    lowStock: lowStock.length,
    totalQuantity,
    categories,
    units,
    lastSyncedAt,
    notes: {
      warehouseStock: 'Not available — SmartLife\'s Products API does not expose a per-warehouse stock breakdown, and every synchronized product record has warehouse=null.',
      lowStockCoverage: `Low-stock threshold is only meaningful for ${withThreshold.length} of ${records.length} products — the rest have no alert_quantity set.`,
    },
  });
}

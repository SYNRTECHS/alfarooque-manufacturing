'use strict';

const { getDb } = require('@/lib/db');
const { json, requireSession , requireAction } = require('@/lib/http');
const { classifySmartErpError } = require('../../../../../shared/integrationPlatform');
const { buildVatReport, readLocalFinancialRecords, readCutoverDate, readNativeFinancialDocuments, beforeCutover } = require('@/lib/financialReportData');

export async function GET(req) {
  const { response } = await requireAction(req, 'view'); if (response) return response;
  const url = new URL(req.url);
  const month = url.searchParams.get('month') || 'all';
  const year = url.searchParams.get('year') || 'all';
  const from = url.searchParams.get('from') || '';
  const to = url.searchParams.get('to') || '';
  try {
    const sb = getDb();
    const [sales, purchases, cutoverDate] = await Promise.all([
      readLocalFinancialRecords(sb, 'sales_invoice'),
      readLocalFinancialRecords(sb, 'purchase_invoice'),
      readCutoverDate(sb),
    ]);
    /* Cutover rule: without a cutover date this is SmartLife only, exactly as before. */
    const [nativeSales, nativePurchases] = await Promise.all([
      readNativeFinancialDocuments(sb, 'invoice', cutoverDate),
      readNativeFinancialDocuments(sb, 'bill', cutoverDate),
    ]);
    const importedSales = beforeCutover(sales.records, cutoverDate, r => r.date);
    const importedPurchases = beforeCutover(purchases.records, cutoverDate, r => r.date);
    return json({
      source: cutoverDate ? `SmartLife snapshot before ${cutoverDate} + native Alfarooque documents from ${cutoverDate}` : 'SmartLife synchronized local snapshot',
      connected: true,
      ...buildVatReport(importedSales.concat(nativeSales), importedPurchases.concat(nativePurchases), month, year, from, to),
      sourceCounts: { sales: importedSales.length, purchases: importedPurchases.length, nativeSales: nativeSales.length, nativePurchases: nativePurchases.length },
      cutoverDate,
    });
  } catch (error) {
    const classification = classifySmartErpError(error);
    const status = classification === 'permission_required' ? 403 : 502;
    return json({
      connected: false,
      permission_required: classification === 'permission_required',
      connection_error: classification === 'connection_error',
      error: error?.message || 'VAT data source is unavailable.',
    }, status);
  }
}

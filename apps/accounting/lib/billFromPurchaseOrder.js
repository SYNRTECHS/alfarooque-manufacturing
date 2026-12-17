'use strict';

/* Purchase invoice (native bill) from an Inventory purchase order (supabase/acc-schema-v26-bill-from-purchase-order.sql).

   read(): what the full-page editor is filled with: the order's supplier and lines (quantity ordered, unit cost, the
   Inventory item), what was received so far, and the bill already made from it, if any. Read-only.
   save(): creates the DRAFT through acc_bill_from_purchase_order, which validates and totals exactly like acc_save_bill,
   links the bill to the order and refuses a second live bill for it. Such a bill never moves stock: the goods arrive
   through Inventory goods receipts against the order, so the database refuses a warehouse destination. */

const { DocumentError, preflightLines, cleanPayload, call } = require('./nativeDocuments');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE = bill => bill && !['Reversed', 'Cancelled'].includes(bill.status);
const text = v => (v == null ? '' : String(v).trim());

function readError(scope, error) {
  console.error(`[bill-from-po] ${scope}:`, error && error.message);
  return new DocumentError(500, 'SERVER_ERROR', 'Could not load the purchase order.');
}

async function read(sb, poId) {
  if (!UUID_RE.test(String(poId || ''))) throw new DocumentError(404, 'PO_NOT_FOUND', 'Purchase order not found.');
  const { data: po, error } = await sb.from('inv_purchase_orders')
    .select('id, po_number, status, supplier_id, currency, expected_delivery, notes').eq('id', poId).maybeSingle();
  if (error) throw readError('order', error);
  if (!po) throw new DocumentError(404, 'PO_NOT_FOUND', 'Purchase order not found.');

  const [items, supplier, bills, settings] = await Promise.all([
    sb.from('inv_purchase_order_items').select('id, product_id, material_id, description, qty_ordered, qty_received, unit_cost, created_at')
      .eq('po_id', poId).order('created_at'),
    po.supplier_id
      ? sb.from('inv_suppliers').select('id, name, email, address, city, country, vat_number').eq('id', po.supplier_id).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    sb.from('acc_bills').select('id, bill_number, status, total_amount, version').eq('purchase_order_id', poId),
    sb.from('acc_settings').select('vat_rate').limit(1).maybeSingle(),
  ]);
  if (items.error) throw readError('lines', items.error);
  if (supplier.error) throw readError('supplier', supplier.error);
  if (bills.error) throw readError('bills', bills.error);

  const rows = items.data || [];
  const productIds = [...new Set(rows.map(r => r.product_id).filter(Boolean))];
  const materialIds = [...new Set(rows.map(r => r.material_id).filter(Boolean))];
  const [products, materials] = await Promise.all([
    productIds.length ? sb.from('inv_products').select('id, name').in('id', productIds) : Promise.resolve({ data: [], error: null }),
    materialIds.length ? sb.from('inv_materials').select('id, name').in('id', materialIds) : Promise.resolve({ data: [], error: null }),
  ]);
  if (products.error) throw readError('products', products.error);
  if (materials.error) throw readError('materials', materials.error);
  const names = new Map([...(products.data || []), ...(materials.data || [])].map(r => [r.id, r.name]));

  /* VAT rate: the company default (acc_settings.vat_rate; 15 when not set, as acc_save_bill does). The order holds no
     tax, so the user checks it on the form. A configured 0 stays 0. */
  if (settings.error) throw readError('settings', settings.error);
  const configured = settings.data ? settings.data.vat_rate : null;
  const rate = configured === null || configured === undefined || configured === '' ? 15 : Number(configured);
  const s = supplier.data;
  return {
    purchase_order: {
      id: po.id, po_number: po.po_number, status: po.status, currency: po.currency, expected_delivery: po.expected_delivery,
      convertible: ['ordered', 'partial', 'received'].includes(po.status),
    },
    existing_bill: (bills.data || []).find(LIVE) || null,
    form: {
      vendor_name: s ? text(s.name) : '',
      vendor_email: s ? text(s.email) : '',
      vendor_address: s ? [s.address, s.city, s.country].map(text).filter(Boolean).join(', ') : '',
      vendor_vat_number: s ? text(s.vat_number) : '',
      currency: text(po.currency) || 'SAR',
      notes: po.po_number ? `Purchase order ${po.po_number}` : '',
    },
    lines: rows.map(r => ({
      description: text(r.description) || names.get(r.product_id || r.material_id) || '',
      qty: r.qty_ordered == null ? '' : String(Number(r.qty_ordered)),
      qty_received: Number(r.qty_received) || 0,
      unit_price: r.unit_cost == null ? '' : String(Number(r.unit_cost)),
      discount_pct: 0,
      tax_rate: Number.isFinite(rate) ? rate : 15,
      inv_product_id: r.product_id || '',
      inv_material_id: r.material_id || '',
    })),
  };
}

async function save(sb, poId, body, actor, headerKey) {
  if (!UUID_RE.test(String(poId || ''))) throw new DocumentError(404, 'PO_NOT_FOUND', 'Purchase order not found.');
  if (!text(body.vendor_name)) throw new DocumentError(400, 'PARTY_REQUIRED', 'Supplier name is required.');
  if (body.destination_type === 'warehouse') {
    throw new DocumentError(400, 'PO_STOCK_VIA_RECEIPT', 'A purchase invoice made from a purchase order does not receive stock. Receive the goods with an Inventory goods receipt against the order.');
  }
  preflightLines(body.lines);
  const key = String(headerKey || body.idempotency_key || '').trim() || undefined;
  if (key && key.length > 120) throw new DocumentError(400, 'INVALID_IDEMPOTENCY_KEY', 'The request key is too long.');
  const payload = cleanPayload('bill', body, { idempotency_key: key });
  return call(sb, 'acc_bill_from_purchase_order', { p_purchase_order_id: poId, p_payload: payload, p_actor: actor });
}

module.exports = { read, save };

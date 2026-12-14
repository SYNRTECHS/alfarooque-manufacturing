'use strict';

/* What the full-page document editor (components/DocumentEditor.js) sends to /api/invoices and /api/bills.
   Kept here, without React, so the database tests send exactly the same shape the page sends. */

const emptyLine = () => ({ description: '', qty: 1, unit_price: '', discount_pct: 0, tax_rate: 15, inv_product_id: '', inv_material_id: '', unit: '' });

/* Lines without a description are unfinished rows and are left out. `unit` is shown on the page only (the document
   tables have no unit column); the server keeps the keys it knows and ignores the rest. */
function editorPayload(form, lines) {
  return { ...form, lines: (lines || []).filter(line => String(line.description || '').trim()) };
}

module.exports = { emptyLine, editorPayload };

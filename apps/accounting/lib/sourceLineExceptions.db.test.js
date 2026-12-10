'use strict';

/* Lines-against-header exception report (migration v17) against a disposable in-process Postgres (PGlite). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read } = require('./nativeDbTestkit');

const skip = PGlite ? false : 'PGlite is not installed';
const doc = (type, id, payload) => `('alfarooque', 'smartlife', '${type}', '${id}', 'R${id}', 'Party', '2026-01-0${(Number(id) % 9) + 1}', '${JSON.stringify(payload)}'::jsonb)`;

test('each imported document is classified by how its lines relate to its header', { skip }, async () => {
  const db = new PGlite();
  await db.exec(`create table erp_financial_source_records (tenant_id text, source_system text, record_type text, external_id text,
    source_reference text, party_name text, record_date date, raw_payload jsonb);`);
  await db.exec(read('acc-schema-v17-source-exceptions.sql'));
  await db.exec(read('acc-schema-v17-source-exceptions.sql'));                       // re-runnable
  await db.exec(`insert into erp_financial_source_records values
    ${doc('sales_invoice', '1', { grand_total: '115.0000', total_discount: '0.0000', items: [{ total: '57.5000' }, { total: 57.5 }] })},
    ${doc('sales_invoice', '2', { grand_total: '115.0000', items: [{ total: '114.9950' }] })},
    ${doc('purchase_invoice', '3', { grand_total: '5949.0500', total_discount: '1.0500', items: [{ total: '5950.1000' }] })},
    ${doc('sales_invoice', '4', { grand_total: '100.0000', items: [{ total: '90.0000' }] })},
    ${doc('purchase_invoice', '5', { grand_total: '10.0000', items: [] })},
    ${doc('purchase_invoice', '6', { items: [{ total: '10.0000' }] })},
    ('other', 'smartlife', 'sales_invoice', '7', 'R7', 'Other tenant', '2026-01-01', '{"grand_total":"1","items":[]}'::jsonb);`);
  const r = (await db.query('select acc_source_line_exceptions() as r')).rows[0].r;
  assert.deepEqual([r.documents, r.agree], [6, 1]);
  assert.deepEqual(r.by_cause, { rounding: 1, header_discount: 1, unexplained: 1, no_lines: 1, no_header_total: 1 });
  const cause = Object.fromEntries(r.exceptions.map(e => [e.external_id, [e.doc_type, e.cause, e.difference === null ? null : Number(e.difference)]]));
  assert.deepEqual(cause, {
    2: ['invoice', 'rounding', -0.005], 3: ['bill', 'header_discount', 1.05], 4: ['invoice', 'unexplained', -10],
    5: ['bill', 'no_lines', -10], 6: ['bill', 'no_header_total', null],
  });
});

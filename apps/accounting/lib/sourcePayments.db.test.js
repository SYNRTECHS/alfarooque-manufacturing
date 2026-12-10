'use strict';

/* Payment-history import against a real, disposable, in-process Postgres (PGlite) with migration v13 applied.
   Skips when the dev dependency is not installed. Concurrency (two steps at once) is covered on the isolated
   Postgres instead: PGlite has a single connection. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, call, rejects, n } = require('./nativeDbTestkit');
const { validateExport, linkPaymentHistory } = require('./sourcePayments');

const skip = PGlite ? false : 'PGlite is not installed';
const SHA = 'a'.repeat(64);
const ACTOR = '00000000-0000-4000-8000-0000000000aa';

async function db() {
  const d = new PGlite();
  await d.exec(`
    create table erp_financial_source_records (id uuid primary key default gen_random_uuid(), tenant_id text default 'alfarooque', source_system text default 'smartlife',
      record_type text, external_id text, source_reference text, party_name text, record_date date, total_amount numeric, paid_amount numeric, balance_amount numeric, source_status text);
    create table erp_smartlife_journal_entries (tenant_id text default 'alfarooque', source_system text default 'smartlife', entry_id text, entry_date date, fiscal_year text);
    create table erp_smartlife_journal_lines (tenant_id text default 'alfarooque', source_system text default 'smartlife', entry_id text, side text, value numeric, account_id text, account_number text);`);
  await d.exec(read('acc-schema-v13-source-payment-history.sql'));
  return d;
}
const pay = (id, over = {}) => ({ id: String(id), date: '2026-01-05 10:30:00', bond_number: String(id), payment_ref: null, sale_ref: `R${id}`, purchase_ref: null,
  customer: 'Customer', supplier: null, biller: null, paid_by: 'Cash', amount: 100, type: 'received', note: '', operation_type: 'automatic', created_by: 'u', ...over });
const staged = rows => validateExport(rows, 'payments').valid.map((r, i) => ({ ...r, row_index: i }));
async function stage(d, batch, rows) {
  for (const r of rows) await d.query('insert into acc_source_import_rows (batch_id, row_index, payload) values ($1, $2, $3::jsonb)', [batch, r.row_index, JSON.stringify(r)]);
}
async function importAll(d, rows, sha = SHA) {
  const s = await call(d, 'acc_source_import_start', 'payments', 'f.json', sha, rows.length, null, ACTOR);
  await stage(d, s.batch_id, rows);
  for (;;) { const r = await d.query('select acc_source_import_step($1, 2, $2) as r', [s.batch_id, ACTOR]); if (r.rows[0].r.done) break; }
  return (await d.query(`select acc_source_import_finish($1, 'completed', null, $2) as r`, [s.batch_id, ACTOR])).rows[0].r;
}

test('import in steps, interrupted and resumed, stores each row once', { skip }, async () => {
  const d = await db();
  const rows = staged([1, 2, 3, 4, 5].map(i => pay(i)));
  const s = await call(d, 'acc_source_import_start', 'payments', 'f.json', SHA, rows.length, '500.0000', ACTOR);
  assert.equal(s.resumed, false);
  await stage(d, s.batch_id, rows);
  const first = (await d.query('select acc_source_import_step($1, 2, $2) as r', [s.batch_id, ACTOR])).rows[0].r;
  assert.deepEqual([first.processed_rows, first.inserted, first.done], [2, 2, false]);
  await rejects(d.query(`select acc_source_import_finish($1, 'completed', null, $2)`, [s.batch_id, ACTOR]), 'IMPORT_INCOMPLETE');

  const again = await call(d, 'acc_source_import_start', 'payments', 'f.json', SHA, rows.length, '500.0000', ACTOR);   // the same file, later
  assert.deepEqual([again.resumed, again.batch_id, again.processed_rows], [true, s.batch_id, 2]);
  for (;;) { const r = (await d.query('select acc_source_import_step($1, 2, $2) as r', [s.batch_id, ACTOR])).rows[0].r; if (r.done) break; }
  const done = (await d.query(`select acc_source_import_finish($1, 'completed', null, $2) as r`, [s.batch_id, ACTOR])).rows[0].r;
  assert.deepEqual([done.status, done.inserted_rows, done.processed_rows], ['completed', 5, 5]);
  assert.equal(await n(d, 'select count(*) n from acc_source_payments'), 5);
  assert.equal(await n(d, 'select count(*) n from acc_source_import_rows'), 0);
  await rejects(d.query('select acc_source_import_step($1, 2, $2)', [s.batch_id, ACTOR]), 'IMPORT_NOT_RUNNING');
});

test('repeating an import changes nothing; a changed row keeps its previous source values', { skip }, async () => {
  const d = await db();
  await importAll(d, staged([pay(1), pay(2)]));
  const repeat = await importAll(d, staged([pay(1), pay(2)]), 'b'.repeat(64));
  assert.deepEqual([repeat.inserted_rows, repeat.updated_rows, repeat.unchanged_rows], [0, 0, 2]);
  assert.equal(await n(d, 'select count(*) n from acc_source_row_revisions'), 0);

  await d.query(`update acc_source_payments set document_external_id = 'x', link_method = 'reference' where external_id = '1'`);
  const changed = await importAll(d, staged([pay(1, { amount: 90 }), pay(2)]), 'c'.repeat(64));
  assert.deepEqual([changed.inserted_rows, changed.updated_rows, changed.unchanged_rows], [0, 1, 1]);
  const row = (await d.query(`select amount::text, revision, document_external_id from acc_source_payments where external_id = '1'`)).rows[0];
  assert.deepEqual([row.amount, row.revision, row.document_external_id], ['90.0000', 2, null]);     // links are re-derived after a change
  const old = (await d.query(`select revision, (raw_payload->>'amount')::numeric::text a from acc_source_row_revisions where external_id = '1'`)).rows[0];
  assert.deepEqual([old.revision, old.a], [1, '100']);
  assert.equal(await n(d, 'select count(*) n from acc_source_payments'), 2);
});

test('bad input is refused by the database as well', { skip }, async () => {
  const d = await db();
  await rejects(call(d, 'acc_source_import_start', 'orders', 'f', SHA, 1, null, ACTOR), 'INVALID_IMPORT_KIND');
  await rejects(call(d, 'acc_source_import_start', 'payments', 'f', 'nothex', 1, null, ACTOR), 'INVALID_FILE_HASH');
  await rejects(call(d, 'acc_source_import_start', 'payments', 'f', SHA, 0, null, ACTOR), 'EMPTY_IMPORT');
  const s = await call(d, 'acc_source_import_start', 'payments', 'f', SHA, 1, null, ACTOR);
  await rejects(d.query('select acc_source_import_chunk($1, $2::jsonb, $3)', [s.batch_id, JSON.stringify([{ external_id: '1' }]), ACTOR]), 'INVALID_IMPORT_ROW');
  await rejects(d.query('select acc_source_import_chunk($1, $2::jsonb, $3)', [999, '[{}]', ACTOR]), 'IMPORT_NOT_FOUND');
  assert.equal(await n(d, 'select count(*) n from acc_source_payments'), 0);
});

test('links, the history view and the reconciliation agree with the documents', { skip }, async () => {
  const d = await db();
  await d.exec(`insert into erp_financial_source_records (record_type, external_id, source_reference, party_name, record_date, total_amount, paid_amount, balance_amount) values
    ('sales_invoice', '900', 'R1', 'Customer', '2026-01-05', 150, 150, 0), ('sales_invoice', '901', 'R3', 'Customer', '2026-01-06', 80, 80, 0),
    ('purchase_invoice', '258', '252', 'Supplier', '2026-01-07', 73.6, 73.6, 0), ('purchase_invoice', '259', '253', 'Supplier', '2026-01-07', 40, 40, 0);
    insert into erp_smartlife_journal_entries (entry_id, entry_date, fiscal_year) values ('700', '2026-01-05', '2026');
    insert into erp_smartlife_journal_lines (entry_id, side, value, account_id, account_number) values ('700', 'debit', 150, '44', '10303001'), ('700', 'credit', 150, '213', '1020100034');`);
  await importAll(d, staged([pay(1, { amount: 100 }), pay(2, { sale_ref: 'R1', bond_number: '1', amount: 50 }), pay(3, { amount: 79 })]));
  const vouchers = validateExport([
    { bond_id: 50, bond_number: '1', reference: '900', date: '2026-01-05 10:30:00', from_account_id: 213, from_account: 'Customer', to_account_id: 44, to_account: 'Cash box', amount: 150, operation_type: 'sales', journal_id: 700 },
  ], 'vouchers', 'receipt').valid.concat(validateExport([
    { bond_id: 399, bond_number: '251', reference: '258', date: '2026-01-07 10:00:00', from_account_id: 110, from_account: 'Bank', to_account_id: 300, to_account: 'Supplier', amount: 73.6, operation_type: 'purchases', journal_id: 701 },
  ], 'vouchers', 'payment').valid).map((r, i) => ({ ...r, row_index: i }));
  const s = await call(d, 'acc_source_import_start', 'vouchers', 'v.json', 'd'.repeat(64), vouchers.length, null, ACTOR);
  await d.query('select acc_source_import_chunk($1, $2::jsonb, $3)', [s.batch_id, JSON.stringify(vouchers), ACTOR]);
  await d.query(`select acc_source_import_finish($1, 'completed', null, $2)`, [s.batch_id, ACTOR]);

  const links = linkPaymentHistory({
    payments: (await d.query('select * from acc_source_payments')).rows, vouchers: (await d.query('select * from acc_source_vouchers')).rows,
    documents: (await d.query('select * from erp_financial_source_records')).rows,
  });
  const applied = (await d.query('select acc_source_apply_links($1::jsonb, $2) as r', [JSON.stringify([...links.payments, ...links.vouchers]), ACTOR])).rows[0].r;
  assert.deepEqual([applied.payments_changed, applied.vouchers_changed], [3, 2]);
  const second = (await d.query('select acc_source_apply_links($1::jsonb, $2) as r', [JSON.stringify([...links.payments, ...links.vouchers]), ACTOR])).rows[0].r;
  assert.deepEqual([second.payments_changed, second.vouchers_changed], [0, 0]);                      // re-linking is idempotent

  const history = (await d.query(`select row_source, doc_type, document_external_id, amount::text as amount_text, cash_account_name, journal_entry_id from acc_source_payment_history order by doc_type, document_external_id, amount`)).rows;
  assert.deepEqual(history.map(h => [h.row_source, h.doc_type, h.document_external_id, h.amount_text]), [
    ['voucher', 'bill', '258', '73.6000'],            // the voucher is the only record of this payment
    ['payment', 'invoice', '900', '50.0000'], ['payment', 'invoice', '900', '100.0000'], ['payment', 'invoice', '901', '79.0000']]);
  assert.equal(history[1].cash_account_name, 'Cash box');                                           // the bank or cash account comes from the voucher

  const rec = (await d.query('select acc_source_payment_reconciliation() as r')).rows[0].r;
  assert.deepEqual([rec.documents.invoice.agree, rec.documents.invoice.differ, rec.documents.bill.agree, rec.documents.bill.differ], [1, 1, 1, 1]);
  assert.deepEqual(rec.exceptions.map(e => [e.doc_type, e.external_id, Number(e.difference)]), [['bill', '259', 40], ['invoice', '901', 1]]);
  assert.deepEqual([rec.vouchers.with_ledger_entry, rec.vouchers.ledger_amount_agrees, rec.vouchers.without_ledger_entry], [1, 1, 1]);
  assert.equal(Number(rec.control.receivables_by_ledger), -150);                                    // only the credit to the customer is in this tiny ledger
});

'use strict';

/* Account statements (migration v16) against a real, disposable, in-process Postgres (PGlite) with v05, v12, v13, v14
   and v16 applied. Every figure asserted here is worked out by hand in the comments beside the fixture. The same
   checks run against the full imported history on the isolated Postgres (statements-check.js). */

const test = require('node:test');
const assert = require('node:assert/strict');
const { PGlite, read, freshDb, withAdjustmentNotes, call, invoicePayload, billPayload, ACTOR } = require('./nativeDbTestkit');

const skip = PGlite ? false : 'PGlite is not installed';
const PARTY = 'Acme Trading';
const m = v => Number(v).toFixed(2);

async function db0() {
  const db = await freshDb();
  /* The imported-document table as the register and the statement read it (v12 would otherwise create a narrower
     stand-in), and the two ledger tables v13's reconciliation function names. */
  await db.exec(`
    create table erp_financial_source_records (id uuid primary key default gen_random_uuid(), tenant_id text not null default 'alfarooque',
      source_system text not null default 'smartlife', record_type text not null, external_id text not null, source_reference text, party_name text,
      record_date date, due_date date, currency text default 'SAR', subtotal numeric(18,2) default 0, vat_amount numeric(18,2) default 0,
      total_amount numeric(18,2) not null default 0, paid_amount numeric(18,2) not null default 0, balance_amount numeric(18,2) not null default 0,
      source_status text, raw_payload jsonb not null default '{}'::jsonb, created_at timestamptz default now(),
      unique (tenant_id, source_system, record_type, external_id));
    create table erp_smartlife_journal_entries (tenant_id text default 'alfarooque', source_system text default 'smartlife', entry_id text, entry_date date, fiscal_year text);
    create table erp_smartlife_journal_lines (tenant_id text default 'alfarooque', source_system text default 'smartlife', entry_id text, side text, value numeric, account_id text, account_number text);`);
  await withAdjustmentNotes(db);
  await db.exec(read('acc-schema-v13-source-payment-history.sql'));
  await db.exec(read('acc-schema-v14-credits-refunds.sql'));
  await db.exec(read('acc-schema-v16-statements-attachments.sql'));
  await db.exec(read('acc-schema-v16-statements-attachments.sql'));   // re-runnable
  await db.exec("update acc_settings set cutover_date = '2026-12-01'");
  return db;
}

const source = (db, type, ext, party, date, total, paid, balance, raw = {}) => db.query(
  `insert into erp_financial_source_records (record_type, external_id, source_reference, party_name, record_date, total_amount, paid_amount, balance_amount, raw_payload)
   values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`, [type, ext, `REF-${ext}`, party, date, total, paid, balance, JSON.stringify(raw)]);
let seq = 0;
const sourcePayment = (db, docType, ext, kind, at, amount, party = PARTY) => db.query(
  `insert into acc_source_payments (external_id, payment_kind, direction, doc_type, document_external_id, payment_date, amount, voucher_number, party_name, raw_payload, row_hash)
   values ($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, $1)`,
  [`sp-${++seq}`, kind, kind === 'received' ? 'in' : 'out', docType, ext, at, amount, `V${seq}`, party]);

const key = () => `k-${++seq}-${Math.random()}`;
async function invoice(db, date, party = PARTY) {
  const saved = await call(db, 'acc_save_invoice', invoicePayload({ customer_name: party, invoice_date: date }), ACTOR);   // 2 x 100 - 10% + 15% = 207.00
  return call(db, 'acc_post_invoice', saved.invoice.id, saved.invoice.version, ACTOR);
}
const version = async (db, table, id) => (await db.query(`select version from ${table} where id = $1`, [id])).rows[0].version;
const pay = (db, type, id, amount, date) => call(db, 'acc_record_payment', { doc_type: type, doc_id: id, amount, account_key: 'bank', payment_date: date, idempotency_key: key() }, ACTOR);
const statement = async (db, side, party, from = null, to = null) => (await db.query('select acc_party_statement($1, $2, $3::date, $4::date) as r', [side, party, from, to])).rows[0].r;
const registerBalance = async (db, docType, party) => m((await db.query(
  'select coalesce(sum(balance_amount), 0) as b from acc_document_register where in_totals and doc_type = $1 and lower(btrim(party)) = lower(btrim($2))', [docType, party])).rows[0].b);
const kinds = s => s.lines.map(l => l.kind).sort();

/* Customer fixture. Cutover 2026-12-01.
   Imported, before the cutover:
     101  1,000.00 on 10-05, receipts 300.0050 (10-10) and 200.0050 (11-02): paid 500.01, balance 499.99   (partial payment)
     102   -115.00 on 11-10, a return, refunded 115.00 on 11-12: balance 0.00
     103    200.00 on 11-20, paid in full on the document but with no payment row: balance 0.00             (difference line)
   Imported, after the cutover: 104 999.00 on 12-05                                                          (not counted)
   Native:
     N0 207.00 dated 11-15, before the cutover                                                               (not counted)
     N1 207.00 on 12-02; receipt 100.00 (12-03); receipt 50.00 (12-04) reversed; debit note 11.50 (12-06): balance 118.50
     N2 207.00 on 12-03; receipt 207.00 (12-03); credit note for one unit 103.50 (12-05); refund 40.00 (12-06);
        63.50 of its credit applied to N3 (12-07): balance 0.00
     N3 207.00 on 12-04; 63.50 credit applied: balance 143.50
     N4 207.00 on 12-05, reversed: 0.00
   Closing: 499.99 + 118.50 + 143.50 = 761.99 */
async function customerFixture(db) {
  await source(db, 'sales_invoice', '101', '  ACME trading ', '2026-10-05', 1000, 500.01, 499.99);
  await sourcePayment(db, 'invoice', '101', 'received', '2026-10-10 09:00:00', '300.0050');
  await sourcePayment(db, 'invoice', '101', 'received', '2026-11-02 09:00:00', '200.0050');
  await source(db, 'sales_invoice', '102', PARTY, '2026-11-10', -115, -115, 0, { sale_status: 'مرتجع' });
  await sourcePayment(db, 'invoice', '102', 'returned', '2026-11-12 10:00:00', '-115.0000');
  await source(db, 'sales_invoice', '103', PARTY, '2026-11-20', 200, 200, 0);
  await source(db, 'sales_invoice', '104', PARTY, '2026-12-05', 999, 0, 999);
  await source(db, 'sales_invoice', '105', 'Other Co', '2026-10-01', 50, 0, 50);
  /* A purchase with the same SmartLife id and the same party name: the two sides must not mix. */
  await source(db, 'purchase_invoice', '101', PARTY, '2026-10-06', 400, 100, 300);
  await sourcePayment(db, 'bill', '101', 'sent', '2026-10-20 09:00:00', '100.0000');
  /* A payment row that names the party but no document: reported beside the statement, never inside it. */
  await db.query(`insert into acc_source_payments (external_id, payment_kind, direction, doc_type, payment_date, amount, party_name, raw_payload, row_hash)
                  values ('sp-unlinked', 'received', 'in', 'invoice', '2026-10-15 09:00:00', 10, $1, '{}'::jsonb, 'u')`, [PARTY]);

  const n0 = await invoice(db, '2026-11-15');
  const n1 = await invoice(db, '2026-12-02');
  await pay(db, 'invoice', n1.invoice.id, '100.00', '2026-12-03');
  const reversed = await pay(db, 'invoice', n1.invoice.id, '50.00', '2026-12-04');
  await call(db, 'acc_reverse_payment', reversed.payment.id, 'entered twice', ACTOR);
  await call(db, 'acc_issue_adjustment_note', { doc_type: 'invoice', doc_id: n1.invoice.id, note_type: 'debit', reason: 'delivery charge', note_date: '2026-12-06',
    expected_version: await version(db, 'acc_invoices', n1.invoice.id), idempotency_key: key(), lines: [{ description: 'Delivery', qty: 1, unit_price: 10, tax_rate: 15 }] }, ACTOR);
  const n2 = await invoice(db, '2026-12-03');
  await pay(db, 'invoice', n2.invoice.id, '207.00', '2026-12-03');
  await call(db, 'acc_issue_adjustment_note', { doc_type: 'invoice', doc_id: n2.invoice.id, note_type: 'credit', reason: 'one unit returned', note_date: '2026-12-05',
    expected_version: await version(db, 'acc_invoices', n2.invoice.id), idempotency_key: key(), lines: [{ source_line_id: n2.lines[0].id, qty: 1 }] }, ACTOR);
  await call(db, 'acc_record_refund', { doc_type: 'invoice', doc_id: n2.invoice.id, amount: '40.00', account_key: 'bank', reason: 'part refund', refund_date: '2026-12-06', idempotency_key: key() }, ACTOR);
  const n3 = await invoice(db, '2026-12-04');
  await call(db, 'acc_apply_credit', { doc_type: 'invoice', from_id: n2.invoice.id, to_id: n3.invoice.id, amount: '63.50', apply_date: '2026-12-07', idempotency_key: key() }, ACTOR);
  const n4 = await invoice(db, '2026-12-05');
  await call(db, 'acc_reverse_invoice', n4.invoice.id, 'raised in error', n4.invoice.version, ACTOR);
  return { n0, n1, n2, n3, n4 };
}

test('customer statement: every kind of line, running balance, and a closing balance equal to the register', { skip }, async () => {
  const db = await db0();
  const { n1, n2, n3 } = await customerFixture(db);
  const s = await statement(db, 'customer', PARTY);

  assert.equal(s.found, true);
  assert.equal(s.balance_side, 'debit');
  assert.equal(s.cutover_date, '2026-12-01');
  assert.equal(m(s.opening_balance), '0.00', 'no start date, so nothing is carried forward and no opening balance is invented');
  assert.equal(m(s.closing_balance), '761.99');
  assert.equal(m(s.closing_balance), await registerBalance(db, 'sale', PARTY), 'closing balance = the party\'s document balances in the register');
  assert.equal(m(s.current_balance), '761.99');
  assert.equal(m(s.total_debit - s.total_credit), m(s.closing_balance - s.opening_balance));
  assert.deepEqual(kinds(s), ['credit_applied', 'credit_applied', 'credit_note', 'debit_note', 'difference', 'invoice', 'invoice', 'invoice', 'invoice', 'invoice', 'invoice',
    'payment', 'payment', 'payment', 'payment', 'refund', 'refund', 'return', 'reversal']);
  assert.equal(s.line_count, 19);
  assert.equal(s.document_count, 7, '101, 102, 103 imported and N1..N4 native');
  assert.equal(m(s.lines[s.lines.length - 1].balance), m(s.closing_balance), 'the last running balance is the closing balance');
  /* The running balance is the opening balance plus every line so far. */
  let running = 0;
  for (const line of s.lines) { running += Number(line.debit) - Number(line.credit); assert.equal(m(line.balance), m(running), `running balance at line ${line.n}`); }
  assert.deepEqual(s.lines.map(l => l.n), s.lines.map((_, i) => i + 1));
  assert.deepEqual(s.lines.map(l => l.date), [...s.lines.map(l => l.date)].sort(), 'lines are in date order');

  /* Imported invoice 101: four-decimal receipts are summed before rounding, 300.0050 + 200.0050 = 500.01. */
  const of = docKey => s.lines.filter(l => l.doc_key === docKey);
  const a1 = of('smartlife:101');
  assert.deepEqual(a1.map(l => [l.kind, l.source, m(l.debit), m(l.credit)]), [['invoice', 'smartlife', '1000.00', '0.00'], ['payment', 'smartlife', '0.00', '300.01'], ['payment', 'smartlife', '0.00', '200.00']]);
  assert.deepEqual(a1.slice(1).map(l => Number(l.source_amount)), [300.005, 200.005], 'the source amount is kept beside the rounded line');
  assert.equal(a1[0].reference, 'REF-101');
  /* The return is a credit, its refund a debit. */
  assert.deepEqual(of('smartlife:102').map(l => [l.kind, m(l.debit), m(l.credit)]), [['return', '0.00', '115.00'], ['refund', '115.00', '0.00']]);
  /* Paid on the document with no payment row: shown, not hidden. */
  assert.deepEqual(of('smartlife:103').map(l => [l.kind, m(l.debit), m(l.credit)]), [['invoice', '200.00', '0.00'], ['difference', '0.00', '200.00']]);
  assert.equal(s.difference_lines, 1);
  assert.equal(of('smartlife:104').length, 0, 'an imported document dated after the cutover is not in the statement');

  /* Native documents. The reversed 50.00 receipt is not there. */
  assert.deepEqual(of(`native:${n1.invoice.id}`).map(l => [l.kind, l.date, m(l.debit), m(l.credit)]),
    [['invoice', '2026-12-02', '207.00', '0.00'], ['payment', '2026-12-03', '0.00', '100.00'], ['debit_note', '2026-12-06', '11.50', '0.00']]);
  assert.deepEqual(of(`native:${n2.invoice.id}`).map(l => [l.kind, l.date, m(l.debit), m(l.credit)]),
    [['invoice', '2026-12-03', '207.00', '0.00'], ['payment', '2026-12-03', '0.00', '207.00'], ['credit_note', '2026-12-05', '0.00', '103.50'],
      ['refund', '2026-12-06', '40.00', '0.00'], ['credit_applied', '2026-12-07', '63.50', '0.00']]);
  assert.deepEqual(of(`native:${n3.invoice.id}`).map(l => [l.kind, l.date, m(l.debit), m(l.credit)]),
    [['invoice', '2026-12-04', '207.00', '0.00'], ['credit_applied', '2026-12-07', '0.00', '63.50']]);
  assert.equal(s.lines.filter(l => l.kind === 'reversal').length, 1);
  assert.equal(s.lines.some(l => m(l.credit) === '50.00'), false, 'a reversed payment is not in the statement');
  assert.equal(s.lines.every(l => l.source === 'native' || l.source === 'smartlife'), true);

  /* The payment row that names no document stays outside and is counted beside the statement. */
  assert.deepEqual([s.unlinked_payments.count, m(s.unlinked_payments.amount)], [1, '10.00']);
});

test('date range: the opening balance is everything before it, and the range adds up', { skip }, async () => {
  const db = await db0();
  await customerFixture(db);
  /* Before 12-01: 101 (1000.00 - 300.01 - 200.00), 102 (-115.00 + 115.00), 103 (200.00 - 200.00) = 499.99.
     12-01..12-04: N1 207.00, N1 receipt 100.00, N2 207.00, N2 receipt 207.00, N3 207.00 -> debits 621.00, credits 307.00. */
  const s = await statement(db, 'customer', PARTY, '2026-12-01', '2026-12-04');
  assert.deepEqual([m(s.opening_balance), m(s.total_debit), m(s.total_credit), m(s.closing_balance)], ['499.99', '621.00', '307.00', '813.99']);
  assert.equal(s.line_count, 5);
  assert.equal(m(s.lines[0].balance), '706.99', 'the running balance starts from the opening balance');
  assert.equal(m(s.current_balance), '761.99', 'the balance today does not depend on the range');
  assert.equal(s.lines.every(l => l.date >= '2026-12-01' && l.date <= '2026-12-04'), true);

  const early = await statement(db, 'customer', PARTY, null, '2026-10-31');
  assert.deepEqual([m(early.opening_balance), m(early.closing_balance), early.line_count], ['0.00', '699.99', 2]);
  /* Consecutive ranges chain: the closing balance of one is the opening balance of the next. */
  const next = await statement(db, 'customer', PARTY, '2026-11-01', '2026-11-30');
  assert.equal(m(next.opening_balance), m(early.closing_balance));
  assert.equal(m(next.closing_balance), '499.99');
  const rest = await statement(db, 'customer', PARTY, '2026-12-01');
  assert.equal(m(rest.opening_balance), m(next.closing_balance));
  assert.equal(m(rest.closing_balance), '761.99');
  const empty = await statement(db, 'customer', PARTY, '2025-01-01', '2025-12-31');
  assert.deepEqual([empty.line_count, m(empty.opening_balance), m(empty.closing_balance), empty.found], [0, '0.00', '0.00', true]);
});

test('party matching is by the stored name, trimmed and case-insensitive; an unknown party is an empty statement', { skip }, async () => {
  const db = await db0();
  await customerFixture(db);
  assert.equal(m((await statement(db, 'customer', '  acme TRADING  ')).closing_balance), '761.99');
  assert.equal(m((await statement(db, 'customer', 'Other Co')).closing_balance), '50.00');
  const partial = await statement(db, 'customer', 'Acme');
  assert.deepEqual([partial.found, partial.line_count, m(partial.closing_balance)], [false, 0, '0.00'], 'part of a name is not a match');
  const nobody = await statement(db, 'customer', 'No Such Party');
  assert.deepEqual([nobody.found, nobody.lines.length, m(nobody.opening_balance), m(nobody.closing_balance)], [false, 0, '0.00', '0.00']);
});

test('supplier statement: bills are credits, payments are debits, and the sides never mix', { skip }, async () => {
  const db = await db0();
  await customerFixture(db);
  /* Imported: bill 101 400.00, paid 100.00 -> 300.00. After the cutover: 201 80.00 (not counted).
     Native: a bill of 143.75 on 12-09 with 43.75 paid -> 100.00; a bill dated before the cutover (not counted). */
  await source(db, 'purchase_invoice', '201', PARTY, '2026-12-08', 80, 0, 80);
  const post = async date => { const b = await call(db, 'acc_save_bill', billPayload({ vendor_name: PARTY, bill_date: date }), ACTOR); return call(db, 'acc_post_bill', b.bill.id, b.bill.version, ACTOR); };
  const bill = await post('2026-12-09');
  await pay(db, 'bill', bill.bill.id, '43.75', '2026-12-10');
  await post('2026-11-20');

  const s = await statement(db, 'supplier', PARTY);
  assert.equal(s.balance_side, 'credit');
  assert.deepEqual(s.lines.map(l => [l.kind, l.source, m(l.debit), m(l.credit), m(l.balance)]), [
    ['bill', 'smartlife', '0.00', '400.00', '400.00'], ['payment', 'smartlife', '100.00', '0.00', '300.00'],
    ['bill', 'native', '0.00', '143.75', '443.75'], ['payment', 'native', '43.75', '0.00', '400.00']]);
  assert.equal(m(s.closing_balance), '400.00');
  assert.equal(m(s.closing_balance), await registerBalance(db, 'purchase', PARTY));
  assert.equal(m(s.total_credit - s.total_debit), m(s.closing_balance - s.opening_balance), 'a supplier balance grows with credits');
  /* The customer statement of the same name is untouched by the purchase that shares SmartLife id 101. */
  assert.equal(m((await statement(db, 'customer', PARTY)).closing_balance), '761.99');
  assert.equal((await statement(db, 'payroll', PARTY)).found, false, 'an unknown side returns nothing');
});

test('cutover rule on both sides: without a cutover date only imported documents count', { skip }, async () => {
  const db = await db0();
  await customerFixture(db);
  await source(db, 'purchase_invoice', '201', PARTY, '2026-12-08', 80, 0, 80);
  const b = await call(db, 'acc_save_bill', billPayload({ vendor_name: PARTY, bill_date: '2026-12-09' }), ACTOR);
  await call(db, 'acc_post_bill', b.bill.id, b.bill.version, ACTOR);

  /* With the cutover: imported before it + native on/after it. */
  let c = await statement(db, 'customer', PARTY), s = await statement(db, 'supplier', PARTY);
  assert.deepEqual([m(c.closing_balance), m(s.closing_balance)], ['761.99', '443.75']);
  assert.equal(c.lines.some(l => l.source === 'native'), true);
  assert.equal(s.lines.some(l => l.doc_key === 'smartlife:201'), false);

  /* Without it: every imported document, no native document. 499.99 + 999.00 = 1,498.99; 300.00 + 80.00 = 380.00. */
  await db.exec('update acc_settings set cutover_date = null');
  c = await statement(db, 'customer', PARTY); s = await statement(db, 'supplier', PARTY);
  assert.deepEqual([m(c.closing_balance), m(s.closing_balance), c.cutover_date], ['1498.99', '380.00', null]);
  assert.equal([...c.lines, ...s.lines].every(l => l.source === 'smartlife'), true);
  assert.equal(m(c.closing_balance), await registerBalance(db, 'sale', PARTY));
  assert.equal(m(s.closing_balance), await registerBalance(db, 'purchase', PARTY));

  /* A later cutover moves the line: imported 104 (12-05) counts again, native documents dated before it do not. */
  await db.exec("update acc_settings set cutover_date = '2026-12-06'");
  c = await statement(db, 'customer', PARTY);
  assert.equal(c.lines.some(l => l.doc_key === 'smartlife:104'), true);
  assert.equal(c.lines.some(l => l.source === 'native'), false, 'the native invoices are all dated before 12-06');
  assert.equal(m(c.closing_balance), await registerBalance(db, 'sale', PARTY));
});

test('every party: statement balance = register balance, and the lines of a side add up to its total', { skip }, async () => {
  const db = await db0();
  await customerFixture(db);
  for (const [side, docType] of [['customer', 'sale'], ['supplier', 'purchase']]) {
    const parties = (await db.query('select acc_statement_parties($1, null, 200, 0) as r', [side])).rows[0].r;
    let sum = 0;
    for (const p of parties.rows) {
      const s = await statement(db, side, p.party);
      assert.equal(m(s.closing_balance), m(p.balance), `${side} ${p.party_key}`);
      assert.equal(m(s.closing_balance), await registerBalance(db, docType, p.party));
      sum += Number(s.closing_balance);
    }
    assert.equal(m(sum), m(parties.side_balance));
    const lines = (await db.query('select coalesce(sum(amount), 0) as t from acc_party_statement_lines where side = $1', [side])).rows[0].t;
    assert.equal(m(lines), m(parties.side_balance));
  }
});

test('party list: document count and balance per party, search and paging', { skip }, async () => {
  const db = await db0();
  await customerFixture(db);
  const list = async (q, limit, offset) => (await db.query('select acc_statement_parties($1, $2, $3, $4) as r', ['customer', q, limit, offset])).rows[0].r;
  const all = await list(null, 25, 0);
  assert.deepEqual(all.rows.map(r => [r.party_key, r.documents, m(r.balance)]), [['acme trading', 6, '761.99'], ['other co', 1, '50.00']]);
  assert.deepEqual([all.total, all.side_parties, all.side_documents, m(all.side_balance), all.unnamed_documents], [2, 2, 7, '811.99', 0]);
  assert.deepEqual((await list('  ACME ', 25, 0)).rows.map(r => r.party_key), ['acme trading']);
  assert.deepEqual((await list('zzz', 25, 0)).rows, []);
  const second = await list(null, 1, 1);
  assert.deepEqual([second.total, second.limit, second.offset, second.rows.map(r => r.party_key)], [2, 1, 1, ['other co']]);
  assert.equal((await list('%', 25, 0)).total, 0, 'a wildcard is searched for as text');
  assert.equal((await list(null, 100000, -5)).limit, 200, 'the page size is capped');
});

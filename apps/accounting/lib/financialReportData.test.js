'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildVatReport, matchesPeriod, normalizeFinancialDocument } = require('./financialReportData');

test('normalizes verified SmartLife money and date fields without floating-point artifacts', () => {
  const row = normalizeFinancialDocument('sales-invoices', {
    id: 12, date: '2026-08-13T22:10:00+03:00', customer: 'Customer', total: 172.5, total_tax: 22.499999999,
  });
  assert.equal(row.date, '2026-08-13');
  assert.equal(row.total, 172.5);
  assert.equal(row.vat, 22.5);
});

test('period filtering uses stored local date text and does not shift UTC+3 dates', () => {
  assert.equal(matchesPeriod('2026-08-13T00:10:00+03:00', '8', '2026'), true);
  assert.equal(matchesPeriod('2026-07-31T23:10:00Z', '8', '2026'), false);
});

test('VAT report keeps sales and purchase tax separate and calculates net VAT', () => {
  const report = buildVatReport(
    [{ id: 1, date: '2026-08-13', reference_no: 'S-1', customer: 'A', grand_total: 115, total_tax: 15 }],
    [{ id: 2, date: '2026-08-12', reference_no: 'P-1', supplier: 'B', grand_total: 57.5, tax: 7.5 }],
    '8', '2026',
  );
  assert.deepEqual(report.summary, { sales: 115, salesVat: 15, purchases: 57.5, purchaseVat: 7.5, netVat: 7.5, salesCount: 1, purchaseCount: 1 });
  assert.deepEqual(report.rows.map(r => r.type), ['Sale', 'Purchase']);
});

/* ---- cutover rule: imported before the cutover, native posted documents on/after it ---- */
{
  const { readNativeFinancialDocuments, beforeCutover, nativeAsSourceRows, buildVatReport: vat } = require('./financialReportData');
  /* Documents come from the invoice/bill table; credit and debit notes (v12) from acc_adjustment_notes. */
  const fakeSb = (rows, notes = []) => ({ from: table => (table === 'acc_adjustment_notes'
    ? { select: () => ({ eq: async () => ({ data: notes, error: null }) }) }
    : { select: () => ({ in: () => ({ not: () => ({ gte: async () => ({ data: rows, error: null }) }) }) }) }) });
  const posted = { id: 'a', invoice_number: 'INV-2026-00001', invoice_date: '2026-12-05', customer_name: 'C', subtotal: 100, tax_amount: 15, total_amount: 115, paid_amount: 15, status: 'Partially Paid', currency: 'SAR' };
  const reversed = { id: 'b', invoice_number: 'INV-2026-00002', invoice_date: '2026-12-06', customer_name: 'D', subtotal: 200, tax_amount: 30, total_amount: 230, paid_amount: 0, status: 'Reversed', reversed_at: '2027-01-03T10:00:00Z', credit_note_number: 'CN-2027-00001', currency: 'SAR' };

  test('no cutover date means no native document is counted anywhere', async () => {
    assert.deepEqual(await readNativeFinancialDocuments(fakeSb([posted]), 'invoice', null), []);
    assert.equal(beforeCutover([{ date: '2027-01-01' }], null, r => r.date).length, 1);
  });

  test('imported rows dated on/after the cutover are excluded; undated rows are kept', () => {
    const rows = [{ date: '2026-11-30 10:00:00' }, { date: '2026-12-01 00:00:01' }, { date: null }];
    assert.deepEqual(beforeCutover(rows, '2026-12-01', r => r.date).map(r => r.date), ['2026-11-30 10:00:00', null]);
  });

  test('a reversed native document adds its original and a negative credit note on the reversal date', async () => {
    const docs = await readNativeFinancialDocuments(fakeSb([posted, reversed]), 'invoice', '2026-12-01');
    assert.equal(docs.length, 3);
    const cn = docs.find(d => d.reference_no === 'CN-2027-00001');
    assert.deepEqual([cn.date, cn.grand_total, cn.total_tax], ['2027-01-03', -230, -30]);
    assert.equal(docs.find(d => d.id === 'a').balance_amount, 100);
    const report = vat(docs, [], 'all', '2026', '', '');
    assert.deepEqual([report.summary.sales, report.summary.salesVat], [345, 45], 'Dec 2026 shows both originals; the credit note falls in 2027');
    const all = vat(docs, [], 'all', 'all', '', '');
    assert.deepEqual([all.summary.sales, all.summary.salesVat], [115, 15], 'across all periods the reversal nets to zero');
  });

  test('credit and debit notes count on their own dates; notes on a reversed or uncounted document do not', async () => {
    const adjusted = { ...posted, adjusted_total: -23 };
    const notes = [
      { id: 'n1', invoice_id: 'a', note_type: 'credit', note_number: 'CN-2027-00002', note_date: '2027-01-10', subtotal: 40, tax_amount: 6, total_amount: 46 },
      { id: 'n2', invoice_id: 'a', note_type: 'debit', note_number: 'DN-2027-00001', note_date: '2027-01-11', subtotal: 20, tax_amount: 3, total_amount: 23 },
      { id: 'n3', invoice_id: 'b', note_type: 'credit', note_number: 'CN-2027-00003', note_date: '2027-01-12', subtotal: 1, tax_amount: 0.15, total_amount: 1.15 },
      { id: 'n4', invoice_id: 'elsewhere', note_type: 'credit', note_number: 'CN-2026-00009', note_date: '2026-11-01', subtotal: 9, tax_amount: 1.35, total_amount: 10.35 },
    ];
    const docs = await readNativeFinancialDocuments(fakeSb([adjusted, reversed], notes), 'invoice', '2026-12-01');
    assert.deepEqual(docs.filter(d => d.note_type).map(d => [d.reference_no, d.date, d.grand_total, d.total_tax]),
      [['CN-2027-00002', '2027-01-10', -46, -6], ['DN-2027-00001', '2027-01-11', 23, 3]]);
    assert.equal(docs.find(d => d.id === 'a').balance_amount, 77, 'amount owed 115 - 23 net notes, less 15 paid');
    const jan = vat(docs, [], 'all', '2027', '', '');
    assert.deepEqual([jan.summary.sales, jan.summary.salesVat], [-253, -33], 'January 2027 (VAT-inclusive sales): the full reversal -230/-30 and the two notes -46/-6 and +23/+3');
  });

  test('native rows map onto the dashboard source-row shape', async () => {
    const rows = nativeAsSourceRows(await readNativeFinancialDocuments(fakeSb([posted]), 'invoice', '2026-12-01'), 'sales_invoice');
    assert.deepEqual(rows[0], { record_type: 'sales_invoice', party_name: 'C', record_date: '2026-12-05', total_amount: 115, paid_amount: 15, balance_amount: 100, source_reference: 'INV-2026-00001', currency: 'SAR', source: 'native' });
  });
}

/* ---- settlements of imported documents recorded here (v19): balances net of them, totals and VAT untouched ---- */
{
  const { readLocalFinancialRecords, readCutoverDate, readSourceSettlements, applySourceSettlements, beforeCutover, normalizeFinancialDocument, buildVatReport: vat } = require('./financialReportData');
  const { balanceBreakdown } = require('./balanceBreakdown');
  /* A client answering the three tables these functions read. `summary` may be rows, or an error object. */
  const fakeSb = ({ cutover = '2026-12-01', source = [], summary = [] } = {}) => ({ from(table) {
    const filters = {};
    const answer = () => {
      if (table === 'acc_settings') return { data: { cutover_date: cutover }, error: null };
      if (table === 'acc_source_settlement_summary') return Array.isArray(summary) ? { data: summary, error: null } : { data: null, error: summary };
      return { data: source.filter(r => r.record_type === filters.record_type).map(r => ({ external_id: r.external_id, raw_payload: r.raw_payload })), error: null };
    };
    const api = { select: () => api, eq: (c, v) => { filters[c] = v; return api; }, order: () => api, limit: () => api, maybeSingle: async () => answer(), range: async () => answer() };
    return api;
  } });
  const raw = (id, total, paid, balance, tax = 0) => ({ id, date: '2026-10-05', reference_no: `S-${id}`, customer: 'A', grand_total: String(total), total_tax: String(tax), paid: String(paid), balance: String(balance) });
  const source = [
    { record_type: 'sales_invoice', external_id: '101', raw_payload: raw(101, 1000, 300, '700.0000', 130.43) },
    { record_type: 'sales_invoice', external_id: '102', raw_payload: raw(102, -115, 0, '-115.0000', -15) },
    { record_type: 'sales_invoice', external_id: '103', raw_payload: raw(103, 230, 0, '230.0000', 30) },
  ];
  const settled = (ext, sourcePaid, sourceBalance, amount, over = {}) => ({ record_type: 'sales_invoice', external_id: ext, source_reference: `S-${ext}`, party_name: 'A', record_date: '2026-10-05',
    total_amount: over.total ?? 1000, source_paid_amount: sourcePaid, source_balance_amount: sourceBalance, settled_amount: amount });

  test('Reports: a settled imported document is read net of what was recorded here; the others are the stored objects', async () => {
    const summary = [settled('101', 300, 700, 450.5), settled('102', 0, -115, -115, { total: -115 })];
    const { records } = await readLocalFinancialRecords(fakeSb({ source, summary }), 'sales_invoice');
    const docs = records.map(r => normalizeFinancialDocument('sales-invoices', r));
    assert.deepEqual(docs.map(d => [d.id, d.total, d.vat, d.paid, d.balance]), [['101', 1000, 130.43, 750.5, 249.5], ['102', -115, -15, -115, 0], ['103', 230, 30, 0, 230]]);
    assert.equal(records[2], source[2].raw_payload, 'an untouched document is not copied');
    assert.notEqual(records[0], source[0].raw_payload);
    assert.deepEqual([source[0].raw_payload.balance, source[0].raw_payload.paid_amount], ['700.0000', undefined], 'the stored record is not changed');
    assert.deepEqual(balanceBreakdown(docs.map(d => ({ balance_amount: d.balance }))), { gross: 479.5, credits: 0, net: 479.5, openCount: 2, creditCount: 0 });
    const before = (await readLocalFinancialRecords(fakeSb({ source }), 'sales_invoice')).records;
    assert.deepEqual(vat(records, [], 'all', 'all').summary, vat(before, [], 'all', 'all').summary, 'sales and VAT are the same with and without settlements');
    assert.deepEqual((await readLocalFinancialRecords(fakeSb({ source, summary }), 'purchase_invoice')).records, [], 'a settlement of a sale never touches a purchase with the same id');
  });

  test('before v19 is applied there are no settlements; any other failure is not swallowed', async () => {
    const missing = { message: 'Could not find the table "public.acc_source_settlement_summary" in the schema cache' };
    assert.deepEqual(await readSourceSettlements(fakeSb({ summary: missing })), []);
    assert.deepEqual(await readSourceSettlements(fakeSb({ summary: { message: 'relation "acc_source_settlement_summary" does not exist' } })), []);
    assert.equal((await readLocalFinancialRecords(fakeSb({ source, summary: missing }), 'sales_invoice')).records[0], source[0].raw_payload);
    await assert.rejects(readLocalFinancialRecords(fakeSb({ source, summary: { message: 'connection reset' } }), 'sales_invoice'), error => error.message === 'connection reset');
    assert.deepEqual(await readSourceSettlements(fakeSb({ summary: [settled('101', 300, 700, 0), settled('103', 0, 230, 30)] })), [settled('103', 0, 230, 30)], 'a document whose settlements cancel out is not listed');
  });

  /* The dashboard's rows: the columns it selects itself, with no id. */
  const row = (type, ref, total, paid, balance, over = {}) => ({ record_type: type, party_name: 'A', record_date: '2026-10-05', total_amount: total, paid_amount: paid, balance_amount: balance, source_reference: ref, currency: 'SAR', ...over });

  test('dashboard: imported rows leave beforeCutover net of the settlements read with the cutover date', async () => {
    const rows = [row('sales_invoice', 'S-101', 1000, 300, 700), row('sales_invoice', 'S-102', -115, 0, -115), row('sales_invoice', 'S-103', 230, 0, 230),
      row('purchase_invoice', 'S-101', 1000, 300, 700), row('sales_invoice', 'S-104', 999, 0, 999, { record_date: '2026-12-01' })];
    const summary = [settled('101', 300, 700, 450.5), settled('102', 0, -115, -115, { total: -115 })];
    const cutover = await readCutoverDate(fakeSb({ summary }));
    assert.equal(cutover, '2026-12-01');
    const out = beforeCutover(rows, cutover, r => r.record_date);
    assert.deepEqual(out.map(r => [r.record_type, r.source_reference, r.total_amount, r.paid_amount, r.balance_amount]), [
      ['sales_invoice', 'S-101', 1000, 750.5, 249.5], ['sales_invoice', 'S-102', -115, -115, 0], ['sales_invoice', 'S-103', 230, 0, 230], ['purchase_invoice', 'S-101', 1000, 300, 700]]);
    assert.deepEqual([rows[0].balance_amount, rows[0].paid_amount], [700, 300], 'the rows read from the table are not changed');
    assert.equal(out[2], rows[2]);
    assert.deepEqual(balanceBreakdown(out.filter(r => r.record_type === 'sales_invoice')), { gross: 479.5, credits: 0, net: 479.5, openCount: 2, creditCount: 0 });
    assert.equal(beforeCutover(out, cutover, r => r.record_date)[0].balance_amount, 249.5, 'netting is applied once, never twice');

    /* No settlements: the same array filter as before, same objects. */
    const plainCutover = await readCutoverDate(fakeSb({ summary: [] }));
    assert.deepEqual(beforeCutover(rows, plainCutover, r => r.record_date), rows.slice(0, 4));
    /* No cutover date and nothing settled: the rows come back as they are. */
    assert.equal(beforeCutover(rows, await readCutoverDate(fakeSb({ cutover: null })), r => r.record_date), rows);
    /* Raw SmartLife records (Reports, VAT) are not source rows: they pass through whatever the settlements are. */
    await readCutoverDate(fakeSb({ summary }));
    const raws = source.map(s => s.raw_payload);
    assert.deepEqual(beforeCutover(raws, '2026-12-01', r => r.date), raws);
  });

  test('dashboard: when the settlements cannot be read the balances are refused, not shown un-netted', async () => {
    const cutover = await readCutoverDate(fakeSb({ summary: { message: 'connection reset' } }));
    assert.equal(cutover, '2026-12-01', 'the cutover date itself is still answered');
    assert.throws(() => beforeCutover([row('sales_invoice', 'S-101', 1000, 300, 700)], cutover, r => r.record_date), /could not be read/);
    assert.deepEqual(beforeCutover([{ date: '2026-10-01' }], cutover, r => r.date), [{ date: '2026-10-01' }], 'rows that are not imported source rows are unaffected');
    await readCutoverDate(fakeSb({ summary: [] }));
    assert.equal(beforeCutover([row('sales_invoice', 'S-101', 1000, 300, 700)], cutover, r => r.record_date).length, 1);
  });

  test('rows are matched by id when they carry one, otherwise by everything they carry; identical rows are netted one per document', () => {
    const twins = [row('sales_invoice', 'S-9', 500, 0, 500), row('sales_invoice', 'S-9', 500, 0, 500), row('sales_invoice', 'S-9', 500, 100, 400)];
    const one = applySourceSettlements(twins, [settled('a', 0, 500, 200, { total: 500 })].map(s => ({ ...s, source_reference: 'S-9' })));
    assert.deepEqual(one.map(r => r.balance_amount), [300, 500, 400], 'one settled document nets exactly one of two identical rows');
    const both = applySourceSettlements(twins, [settled('a', 0, 500, 200, { total: 500 }), settled('b', 0, 500, 500, { total: 500 })].map(s => ({ ...s, source_reference: 'S-9' })));
    assert.deepEqual(both.map(r => r.balance_amount), [300, 0, 400]);
    const byId = applySourceSettlements([{ ...twins[0], external_id: 'b' }, { ...twins[1], external_id: 'a' }], [{ ...settled('a', 0, 500, 200, { total: 500 }), source_reference: 'something else' }]);
    assert.deepEqual(byId.map(r => [r.external_id, r.balance_amount, r.paid_amount]), [['b', 500, 0], ['a', 300, 200]]);
    /* A settled document outside the rows asked for (another period) changes nothing; native rows are never touched. */
    const native = [{ ...row('sales_invoice', 'S-101', 1000, 300, 700), source: 'native' }];
    assert.equal(applySourceSettlements(native, [settled('101', 300, 700, 100)]), native);
    assert.equal(applySourceSettlements(twins, [settled('zzz', 0, 77, 7)]), twins);
    assert.equal(applySourceSettlements(twins, []), twins);
  });
}

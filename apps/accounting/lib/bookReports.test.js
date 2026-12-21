'use strict';

/* Financial reports of the books: the arithmetic and the one table definition behind the screen, Excel and PDF.
   Pure; every figure is made up. The database side is in bookReports.db.test.js. */

const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const R = require('./bookReports');
const { reportTable, entryLinesTable, REPORTS } = require('./bookReportTables');
const { buildTableWorkbook, buildLedgerWorkbook } = require('./reportExcel');
const { balanceBreakdown } = require('./balanceBreakdown');
const { LEDGER_REPORTS, totalsFor } = require('./ledgerReportDefs');
const native = require('./nativeLedgerReports');

const row = (code, type, opening, debit, credit, extra = {}) => ({ account_id: `id-${code}`, account_code: code, name: `N${code}`, name_ar: null, account_type: type,
  parent_id: null, is_postable: true, is_active: true, in_chart: true, own_opening: opening, own_debit: debit, own_credit: credit, ...extra });
const tbOf = (rows, extra = {}) => R.buildTrialBalance({ date_from: '2026-07-01', date_to: '2026-07-31', basis: 'native', scope: null, rows, ...extra });

test('trial balance: headings total the accounts below them, each account counts once, a difference is reported not hidden', () => {
  const t = tbOf([
    row('1', 'Asset', 0, 0, 0, { is_postable: false }),
    row('11', 'Asset', 0, 0, 0, { parent_id: 'id-1', is_postable: false }),
    row('1101', 'Asset', 100, 50.1234, 20, { parent_id: 'id-11' }),
    row('1102', 'Asset', -30, 0, 0, { parent_id: 'id-11' }),
    row('2', 'Liability', -70, 20, 50.1234),
    row('9', null, 0, 0, 0, { is_active: false }),                // inactive and empty: left out
    row('8', null, 0, 0, 0),                                      // active and empty: kept (the table hides it)
  ]);
  const by = Object.fromEntries(t.rows.map(r => [r.account_code, r]));
  assert.deepEqual(t.rows.map(r => r.account_code), ['1', '11', '1101', '1102', '2', '8']);
  assert.deepEqual([by['1'].level, by['11'].level, by['1101'].level], [0, 1, 2]);
  assert.deepEqual([by['11'].opening_debit, by['11'].debit, by['11'].credit, by['11'].closing_debit], [70, 50.1234, 20, 100.1234], 'a heading nets the accounts below it');
  assert.deepEqual([by['1'].closing_debit, by['1102'].opening_credit, by['1102'].closing_credit], [100.1234, 30, 30]);
  assert.deepEqual(t.totals, { opening_debit: 100, opening_credit: 100, debit: 70.1234, credit: 70.1234, closing_debit: 130.1234, closing_credit: 130.1234, accounts_with_figures: 3 });
  assert.equal(t.balanced, true);

  const off = tbOf([row('1101', 'Asset', 0, 10.0001, 0), row('2', 'Liability', 0, 0, 10)]);
  assert.equal(off.balanced, false);
  assert.deepEqual(off.differences, { opening: 0, movement: 0.0001, closing: 0.0001 });
  const table = reportTable('trial-balance', off, 'en');
  assert.deepEqual(table.checks.map(c => [c.ok, c.value]), [[true, 0], [false, 0.0001], [false, 0.0001]]);

  /* a parent loop in the chart cannot hang the report */
  const loop = tbOf([row('A', 'Asset', 1, 0, 0, { parent_id: 'id-B' }), row('B', 'Asset', 0, 0, 0, { parent_id: 'id-A' }), row('C', 'Equity', -1, 0, 0)]);
  assert.equal(loop.totals.opening_debit, 1);
  /* an imported account that is not in the chart has no id, no parent and no type */
  const stray = tbOf([{ account_id: null, account_code: '7777', name: 'Imported only', account_type: null, parent_id: null, in_chart: false, own_opening: 0, own_debit: 5, own_credit: 0 }, row('2', 'Liability', 0, 0, 5)]);
  assert.deepEqual([stray.not_in_chart, stray.rows[0].key, stray.rows[0].level], [1, 'code:7777', 0]);
  assert.match(reportTable('trial-balance', stray, 'en').warnings[0], /1 imported account number\(s\)/);
  assert.equal(reportTable('trial-balance', stray, 'ar').rows.find(r => r.code === '7777').type, 'ليس في الدليل');
});

test('statements: the result is beside equity, split into earlier years and the current year; untyped accounts are counted, not guessed', () => {
  const period = tbOf([row('1101', 'Asset', 500, 300, 0), row('2201', 'Equity', -400, 0, 0), row('2202', 'Equity', -60, 0, 0),
    row('4101', 'Revenue', -90, 0, 400), row('5101', 'Expense', 50, 100, 0)]);
  /* from the first day of the fiscal year: 30 of the 40 brought forward belongs to earlier years */
  const year = tbOf([row('1101', 'Asset', 430, 370, 0), row('2201', 'Equity', -400, 0, 0), row('2202', 'Equity', -60, 0, 0),
    row('4101', 'Revenue', -50, 0, 440), row('5101', 'Expense', 20, 130, 0)], { date_from: '2026-01-01' });
  const s = R.buildStatements(period, year);
  assert.deepEqual([s.income.result, s.position.result_brought_forward, s.position.result_not_closed, s.position.total_equity], [300, 40, 340, 460]);
  assert.deepEqual(s.treatment, { fiscal_year_start: '2026-01-01', prior_years_result_not_closed: 30, current_year_result: 310, total: 340, difference: 0, agrees: true });
  assert.deepEqual([s.position.total_assets, s.position.total_liabilities_and_equity, s.difference, s.balanced, s.complete], [800, 800, 0, true, true]);
  const lines = reportTable('statements', s, 'en').rows;
  assert.deepEqual(lines.filter(r => /earlier fiscal years|current fiscal year/.test(r.line)).map(r => r.amount), [30, 310]);
  assert.ok(lines.find(r => /Retained|N2202/.test(r.line)), 'retained earnings is an equity line as posted');

  /* a year trial balance that disagrees is reported */
  const bad = R.buildStatements(period, tbOf([row('4101', 'Revenue', 0, 0, 1)], { date_from: '2026-01-01' }));
  assert.deepEqual([bad.treatment.agrees, bad.treatment.difference], [false, -339]);
  assert.equal(R.buildStatements(period, null).treatment, null);

  const untyped = R.buildStatements(tbOf([row('1101', 'Asset', 0, 75, 0), row('9', null, 0, 0, 75), row('8', null, 0, 0, 0), row('H', null, 0, 0, 0, { is_postable: false })]), null);
  assert.deepEqual([untyped.complete, untyped.untyped_count, untyped.untyped_in_chart, untyped.untyped.net_balance, untyped.difference], [false, 1, 2, -75, 0]);
  const t = reportTable('statements', untyped, 'en');
  assert.match(t.warnings[0], /incomplete: 1 account\(s\)/);
  assert.match(t.notes.join(' '), /2 postable account\(s\) of the chart have no type yet/);
  assert.equal(t.checks[0].ok, false);
});

test('the dashboard\'s ledger figures are the income statement: cost of sales, gross profit, operating expenses and net profit agree for the same period', () => {
  /* Accounts numbered as SmartLife numbers them, typed as its sections mean (3xx, 5xx expense; 4xx, 6xx revenue). */
  const period = tbOf([
    row('40101', 'Revenue', 0, 0, 1000), row('40201', 'Revenue', 0, 80, 0), row('40301', 'Revenue', 0, 20.5, 0),
    row('30101', 'Expense', 0, 400, 0), row('30201', 'Expense', 0, 0, 30), row('30301', 'Expense', 0, 0, 10.25),
    row('50101', 'Expense', 0, 150, 0), row('50201', 'Expense', 0, 0, 12), row('50301', 'Expense', 0, 40, 0),
    row('60101', 'Revenue', 0, 0, 25.5), row('60201', 'Revenue', 0, 0, 4),
    row('10301', 'Asset', 0, 1081.75, 690.5), row('20101', 'Equity', 0, 0, 0),
  ]);
  const layout = R.smartlifeIncomeSections(period);
  /* what /api/smartlife/income-statement (the dashboard's source) computes from balances that are positive on the
     account's normal side: the same formulas, here from the ledger movement */
  assert.deepEqual(layout.amounts, { sales: 1000, salesReturns: 80, salesDiscount: 20.5, purchases: 400, purchaseReturns: 30, purchaseDiscount: 10.25,
    gaExpenses: 150, sellingMarketing: -12, otherExpenses: 40, operatingIncome: 25.5, otherIncome: 4 });
  assert.deepEqual([layout.netSales, layout.salesCost, layout.totalProfit, layout.totalExpenses, layout.totalIncome, layout.netProfitLoss], [899.5, 359.75, 539.75, 178, 29.5, 391.25]);
  const s = R.buildStatements(period, period);
  assert.equal(layout.netProfitLoss, s.income.result, 'net profit');
  assert.equal(R.r4(layout.netSales + layout.totalIncome), s.income.total_revenue, 'revenue = net sales + other income');
  assert.equal(R.r4(layout.salesCost + layout.totalExpenses), s.income.total_expenses, 'expenses = cost of sales + operating expenses');
  assert.equal(R.r4(layout.totalProfit - layout.totalExpenses + layout.totalIncome), s.income.result, 'gross profit − operating expenses + other income');
  /* an opening balance is not part of a period's income */
  assert.equal(R.smartlifeIncomeSections(tbOf([row('40101', 'Revenue', -500, 0, 100)])).netSales, 100);
});

test('general ledger: running balance from the opening, exact to four decimals', () => {
  const gl = R.buildAccountLedger({ date_from: '2026-07-01', date_to: '2026-07-31', basis: 'native', account: { account_code: '12', name: 'Receivables' }, opening: '230.0000',
    lines: [{ src: 'native', entry_key: 'a', entry_date: '2026-07-05', entry_no: 'JE-1', entry_kind: 'invoice', debit: 207.1234, credit: 0 },
      { src: 'native', entry_key: 'b', entry_date: '2026-07-10', entry_no: 'JE-2', entry_kind: 'payment', debit: 0, credit: 0.1234 }] });
  assert.deepEqual(gl.lines.map(l => l.balance), [437.1234, 437]);
  assert.deepEqual(gl.totals, { lines: 2, debit: 207.1234, credit: 0.1234, closing: 437 });
  const table = reportTable('ledger', gl, 'ar');
  assert.deepEqual([table.rows[0].balance, table.rows[3].balance, table.rows[1].kind, table.rows[1]._drill], [230, 437, 'فاتورة مبيعات', { type: 'entry', src: 'native', key: 'a' }]);
  assert.equal(reportTable('ledger', R.buildAccountLedger({ account: { account_code: '1' }, opening: 0, lines: [] }), 'en').empty, true);
});

test('daily move of native entries: the SmartLife row shape, totals from unrounded figures, running balance in posting order', () => {
  const raw = { entries: 2, lines: [
    { entry_key: 'e1', entry_date: '2026-07-05', entry_no: 'JE-2026-00002', entry_kind: 'invoice', reference: 'INV-1', account_code: '12', account_name: 'Receivables', description: 'x', debit: 10.005, credit: 0 },
    { entry_key: 'e1', entry_date: '2026-07-05', entry_no: 'JE-2026-00002', entry_kind: 'invoice', reference: 'INV-1', account_code: '4101', account_name: 'Sales', description: 'y', debit: 0, credit: 10.005 },
    { entry_key: 'e2', entry_date: '2026-07-06', entry_no: 'JE-2026-00003', entry_kind: 'weird_new_kind', reference: null, account_code: '5101', account_name: 'Rent', description: 'z', debit: 10.004, credit: 0 },
    { entry_key: 'e2', entry_date: '2026-07-06', entry_no: 'JE-2026-00003', entry_kind: 'weird_new_kind', reference: null, account_code: '1101', account_name: 'Cash', description: 'z', debit: 0, credit: 10.004 }] };
  const j = R.buildJournal(raw);
  assert.deepEqual(j.totals, { rows: 4, entries: 2, debit: 20.01, credit: 20.01, net: 0 }, '10.005 + 10.004 = 20.009 rounds once to 20.01, not line by line');
  assert.deepEqual(j.records.map(r => r.balance), [10.01, 0, 10, 0]);
  assert.deepEqual([j.records[0].transaction_type, j.records[2].transaction_type, j.records[0].credit, j.records[0].transaction_id], ['Sales invoice', 'weird_new_kind', null, 'e1']);
  assert.ok(!('__seq' in j.records[0]));
  assert.deepEqual(R.buildJournal(raw, { sort: 'account_number', direction: 'desc' }).records.map(r => r.account_number), ['5101', '4101', '1101', '12']);
  assert.equal(R.buildJournal(raw, { lang: 'ar' }).records[0].transaction_type, 'فاتورة مبيعات');
  /* every native column is a field the builder produces */
  const def = native.nativeReportDef('daily-move');
  for (const col of def.columns) assert.ok(col.key in j.records[0], col.key);
  assert.ok(!def.columns.some(c => ['time', 'cost_center', 'branch_name'].includes(c.key)), 'columns the native ledger does not record are not shown empty');
  assert.deepEqual(totalsFor(def, j.totals).map(t => t.value), ['4', '20.01', '20.01', '0.00']);
});

test('native vouchers: posted sides, documents, reversed ones marked and out of the total; which listing shows which direction', () => {
  const raw = { direction: 'in', payments: [
    { id: 'p1', payment_number: 'RCPT-1', payment_date: '2026-07-10', party_name: 'Acme', amount: '100.00', currency: 'SAR', account_key: 'bank', purpose: 'payment', reversed: false,
      entry_key: 'e1', journal_number: 'JE-5', debit_accounts: [{ code: '1102', name: 'Bank' }], credit_accounts: [{ code: '12', name: 'Receivables' }],
      documents: [{ kind: 'invoice', id: 'i1', number: 'INV-1', amount: 60 }, { kind: 'imported', record_type: 'sales_invoice', external_id: '50/1', number: 'REF-501', amount: 40 }] },
    { id: 'p2', payment_number: 'RCPT-2', payment_date: '2026-07-11', party_name: 'Beta', amount: 30, account_key: 'cash', purpose: 'refund', reversed: true, reversal_reason: 'error',
      entry_key: 'e2', journal_number: 'JE-6', debit_accounts: [{ code: '1101', name: 'Cash' }], credit_accounts: [{ code: '2101', name: 'Payables' }],
      documents: [{ kind: 'bill', id: 'b1', number: 'BILL-1', amount: -30 }] }] };
  const p = R.buildPayments(raw);
  assert.deepEqual(p.totals, { rows: 1, amount: 100, reversed_rows: 1, reversed_amount: 30 });
  assert.deepEqual(p.records.map(r => [r.receipt_number, r.status, r.debit_account_number, r.credit_account, r.documents_text]),
    [['RCPT-1', 'Posted', '1102', 'Receivables', 'INV-1, REF-501'], ['RCPT-2', 'Reversed', '1101', 'Payables', 'BILL-1']]);
  assert.deepEqual(p.records[0].documents.map(d => d.href), ['/invoices/i1', '/smartlife/sales-invoices/50%2F1/print']);
  assert.equal(p.records[1].documents[0].href, '/bills/b1');
  for (const key of ['receipts', 'cash-receipts']) {
    const def = native.nativeReportDef(key);
    for (const col of def.columns) assert.ok(col.key in p.records[0], `${key}.${col.key}`);
    assert.equal(totalsFor(def, p.totals).length, 4);
    assert.match(def.title, key === 'receipts' ? /money paid out/ : /money received/);
  }
  /* the SmartLife listings are unchanged */
  assert.deepEqual(LEDGER_REPORTS.receipts.columns.map(c => c.key).slice(0, 3), ['receipt_number', 'reference', 'date']);
  assert.equal(LEDGER_REPORTS['daily-move'].columns.length, 13);
  const req = url => ({ url: `http://localhost${url}` });
  assert.deepEqual([native.isNativeBasis(req('/api/smartlife/daily-move?basis=native')), native.isNativeBasis(req('/api/smartlife/daily-move')), native.isNativeBasis(req('/x?basis=smartlife'))], [true, false, false]);
});

test('cash flow: a flow is classified only with evidence, and the identity is reported with its difference', () => {
  const c = (over) => R.classifyCashFlow({ in_chart: true, roles: [], account_type: 'Asset', ...over });
  assert.deepEqual(c({ roles: ['receivables'] }), { category: 'customers', evidence: 'posting_role:receivables' });
  assert.deepEqual(c({ roles: ['payables'], account_type: 'Liability' }), { category: 'suppliers', evidence: 'posting_role:payables' });
  assert.deepEqual(c({ roles: ['sales'], account_type: 'Revenue' }).category, 'cash_sales');
  assert.deepEqual(c({ roles: ['purchases'], account_type: 'Expense' }).category, 'cash_purchases');
  assert.deepEqual(c({ roles: ['inventory'] }), { category: 'cash_purchases', evidence: 'posting_role:inventory' });
  assert.deepEqual(c({ roles: ['input_vat', 'output_vat'], account_type: 'Liability' }), { category: 'vat', evidence: 'posting_role:output_vat' });
  assert.deepEqual(c({ account_type: 'Revenue' }), { category: 'other_income', evidence: 'account_type:Revenue' });
  assert.deepEqual(c({ account_type: 'Expense' }), { category: 'expenses', evidence: 'account_type:Expense' });
  assert.deepEqual(c({ account_type: 'Equity' }), { category: 'owners', evidence: 'account_type:Equity' });
  assert.deepEqual(c({ account_type: 'Asset' }), { category: 'unclassified', evidence: null, reason: 'asset_or_liability_without_role' });
  assert.deepEqual(c({ account_type: 'Liability' }).reason, 'asset_or_liability_without_role');
  assert.deepEqual(c({ account_type: null }).reason, 'no_account_type');
  assert.deepEqual(c({ in_chart: false, account_type: null }).reason, 'not_in_chart');
  assert.deepEqual(c({ opening_journal: true, roles: ['receivables'] }), { category: 'opening_journal', evidence: 'opening_balance_entry' });

  const raw = { date_from: '2026-07-01', date_to: '2026-07-31', basis: 'native', cash_accounts_mapped: 2,
    cash_accounts: [{ account_code: '1101', name: 'Cash', roles: 'cash', opening: 100, debit: 130, credit: 60, closing: 170 }, { account_code: '1102', name: 'Bank', roles: 'bank', opening: 0, debit: 0, credit: 0, closing: 0 }],
    flows: [{ src: 'native', account_code: '12', name: 'Receivables', account_type: 'Asset', in_chart: true, roles: ['receivables'], opening_journal: false, amount: 130, entries: 2 },
      { src: 'native', account_code: '5101', name: 'Rent', account_type: 'Expense', in_chart: true, roles: [], opening_journal: false, amount: -60, entries: 1 }],
    cash_only_entries: { entries: 0, turnover: 0, net: 0 } };
  const cf = R.buildCashFlow(raw);
  assert.deepEqual([cf.opening_cash, cf.net_movement, cf.closing_cash, cf.cash_account_movement, cf.difference, cf.identity_holds], [100, 70, 170, 70, 0, true]);
  /* an entry of the source ledger that does not balance leaves a difference: it is shown, the statement is not adjusted */
  const off = R.buildCashFlow({ ...raw, flows: [{ ...raw.flows[0], amount: 130.0001 }, raw.flows[1]] });
  assert.deepEqual([off.difference, off.identity_holds, off.closing_cash], [0.0001, false, 170]);
  const table = reportTable('cash-flow', off, 'en');
  assert.deepEqual(table.checks.map(k => [k.ok, k.value]), [[false, 0.0001]]);
  assert.equal(table.rows.find(r => r._kind === 'check').amount, 0.0001);
  assert.equal(table.rows.find(r => r.code === '12')._drill.type, 'cash');
  assert.match(reportTable('cash-flow', cf, 'ar').notes.join(' '), /الطريقة المباشرة/);
  const none = R.buildCashFlow({ ...raw, cash_accounts_mapped: 0, cash_accounts: [] });
  assert.deepEqual([none.available, none.reason], [false, 'NO_CASH_ACCOUNTS_MAPPED']);
  assert.deepEqual(reportTable('cash-flow', none, 'en').rows, []);
});

test('aging: bucket edges, credits beside the buckets, the total by the one definition of receivables and payables', () => {
  const b = (due, asOf, ageBy, docDate) => R.agingBucket({ due_date: due, doc_date: docDate }, asOf, ageBy);
  assert.deepEqual(['2026-08-01', '2026-07-31', '2026-07-02', '2026-07-01', '2026-06-01', '2026-05-31', '2026-05-02', '2026-05-01'].map(d => b(d, '2026-07-31').bucket),
    ['not_due', 'not_due', 'd1_30', 'd1_30', 'd31_60', 'd61_90', 'd61_90', 'd90_plus']);
  assert.deepEqual([b('2026-07-01', '2026-07-31').days, b('2026-05-01', '2026-07-31').days, b(null, '2026-07-31')], [30, 91, { bucket: 'no_date', days: null }]);
  assert.deepEqual(['2026-07-31', '2026-07-01', '2026-06-30', '2026-05-01'].map(d => b(null, '2026-07-31', 'document', d).bucket), ['d0_30', 'd0_30', 'd31_60', 'd90_plus']);
  assert.equal(b('2024-02-29', '2024-03-01').days, 1, 'calendar days, leap day included');

  const docs = [
    { doc_key: 'a', source: 'native', native_id: 'n1', number: 'INV-1', party: 'Acme', doc_date: '2026-07-05', due_date: '2026-07-20', total_amount: 207, paid_amount: 203.5, balance: 3.5 },
    { doc_key: 'b', source: 'smartlife', external_id: '501', number: 'REF-501', party: 'Acme', doc_date: '2026-02-10', due_date: null, total_amount: 230, paid_amount: 130, balance: 100.004 },
    { doc_key: 'c', source: 'smartlife', external_id: '502', number: 'REF-502', party: 'Beta', doc_date: '2026-05-20', due_date: null, total_amount: -40, paid_amount: 0, balance: -40 },
    { doc_key: 'd', source: 'smartlife', external_id: '503', number: 'REF-503', party: 'Beta', doc_date: '2026-05-21', due_date: null, total_amount: 1, paid_amount: 1, balance: 0.004 }];
  const a = R.buildAging({ side: 'sale', as_of: '2026-09-01', documents: docs });
  const expected = balanceBreakdown(docs.map(d => ({ balance_amount: d.balance })));
  assert.deepEqual([a.totals.gross, a.totals.credits, a.totals.net, a.totals.open_count, a.totals.credit_count], [expected.gross, expected.credits, expected.net, expected.openCount, expected.creditCount]);
  assert.deepEqual([a.totals.gross, a.totals.credits, a.totals.net], [103.5, -40, 63.5]);
  assert.deepEqual([a.totals.d31_60, a.totals.no_date, a.documents.length, a.documents_without_due_date], [3.5, 100, 3, 1], 'a balance that rounds to zero is not open');
  assert.deepEqual(a.parties.map(p => [p.party, p.gross, p.credits, p.net, p.no_date]), [['Acme', 103.5, 0, 103.5, 100], ['Beta', 0, -40, -40, 0]]);
  assert.deepEqual(a.documents.map(d => d.href), ['/invoices/n1', '/smartlife/sales-invoices/501/print', '/smartlife/sales-invoices/502/print']);
  const t = reportTable('aging-receivables', a, 'en');
  assert.equal(t.rows[t.rows.length - 1].net, 63.5);
  assert.equal(t.sections[0].rows.length, 3);
  assert.equal(t.sections[0].rows[2].bucket, 'Credit');
  const p = reportTable('aging-payables', R.buildAging({ side: 'purchase', as_of: '2026-09-01', documents: [docs[1]] }, { ageBy: 'document' }), 'ar');
  assert.deepEqual([p.title, p.columns[0].label, p.columns.some(c => c.key === 'not_due')], ['أعمار الذمم الدائنة', 'المورّد', false]);
  assert.equal(R.buildAging({ side: 'purchase', as_of: '2026-09-01', documents: [docs[1]] }).documents[0].href, '/smartlife/purchases/501/print');
});

test('VAT check: separate accounts compare by account; one shared account compares each side by what posted it and the account net', () => {
  const base = { available: true, date_from: '2026-07-01', date_to: '2026-07-31', counted_from: '2026-07-01', cutover_date: '2026-07-01',
    documents: { output_vat: 40.5, input_vat: 18.75, output_rows: 3, input_rows: 1, output_net: 270, input_net: 125 } };
  const split = R.buildVatCheck({ ...base, same_account: false, ledger: { output_account_movement: 45.5, input_account_movement: 18.75, output_from_sales_documents: 40.5,
    input_from_purchase_documents: 18.75, other_entries: 1, other_entries_net_credit: 5 } });
  assert.deepEqual([split.output.ledger, split.output.difference, split.input.difference, split.net.ledger, split.net.difference, split.agrees], [45.5, -5, 0, 26.75, -5, false]);
  const shared = R.buildVatCheck({ ...base, same_account: true, ledger: { output_account_movement: 21.75, input_account_movement: -21.75, output_from_sales_documents: 40.5,
    input_from_purchase_documents: 18.75, other_entries: 0, other_entries_net_credit: 0 } });
  assert.deepEqual([shared.output.ledger, shared.input.ledger, shared.net.documents, shared.net.ledger, shared.agrees], [40.5, 18.75, 21.75, 21.75, true]);
  assert.match(reportTable('vat-check', shared, 'en').notes.join(' '), /share one account/);
  const none = R.buildVatCheck({ available: false, reason: 'NO_CUTOVER_DATE', date_from: 'a', date_to: 'b' });
  assert.deepEqual([none.available, none.reason], [false, 'NO_CUTOVER_DATE']);
  assert.match(reportTable('vat-check', none, 'ar').unavailable, /غير متاح/);
});

test('inventory and cost centres say what is missing instead of filling it in', () => {
  const inv = R.buildInventory({ as_of: '2026-07-31', cutover_date: null, account: null, stock_now: { available: true, rows: 3, rows_with_stock: 2, rows_without_cost: 1, rows_negative: 1, value: 10 },
    source_product_balances: { captured: true, records: 0 } }, { today: '2026-07-31' });
  assert.deepEqual(inv.missing, ['NO_INVENTORY_ACCOUNT', 'STOCK_ROWS_WITHOUT_COST', 'NEGATIVE_STOCK', 'SOURCE_PRODUCT_BALANCES_NOT_CAPTURED', 'NO_PERPETUAL_INVENTORY_POSTING']);
  assert.deepEqual([inv.valuation_available, inv.stock_now.reliable], [false, false]);
  const t = reportTable('inventory', inv, 'en');
  assert.ok(t.rows.filter(r => /^Not available/.test(r.status)).length >= 3);
  assert.equal(t.missing.length, 5);
  assert.deepEqual(R.buildInventory({ as_of: '2026-07-30', stock_now: { available: false } }, { today: '2026-07-31' }).missing,
    ['NO_INVENTORY_ACCOUNT', 'INVENTORY_TABLES_MISSING', 'SOURCE_PRODUCT_BALANCES_NOT_CAPTURED', 'NO_PERPETUAL_INVENTORY_POSTING', 'STOCK_IS_CURRENT_ONLY']);

  const cc = R.buildCostCenters({ date_from: '2026-01-01', date_to: '2026-12-31', cutover_date: '2026-07-01', imported_to: '2026-06-30',
    imported: [{ number: '', name: null, debit: 100, credit: 170.5, net: -70.5, lines: 5 }, { number: 'CC1', name: 'Factory', debit: 70.5, credit: 0, net: 70.5, lines: 1 }],
    native: { available: false, reason: 'NATIVE_LINES_HAVE_NO_COST_CENTRE', lines_in_period: 17, cost_centres_defined: 4 } });
  assert.deepEqual([cc.assigned.length, cc.unassigned.lines, cc.totals], [1, 5, { debit: 170.5, credit: 170.5, lines: 6 }]);
  const ct = reportTable('cost-centers', cc, 'en');
  assert.match(ct.warnings[0], /17 native line\(s\) in this period are therefore not in this report/);
  assert.deepEqual(ct.rows[1]._drill, { type: 'cost-center', number: 'CC1' });
});

test('the basis and the date range of each part are stated in words, in both languages', () => {
  const crossing = { basis: 'combined', mode: 'crossing', cutover_date: '2026-07-01', parts: [
    { source: 'imported', role: 'opening', from: '2026-01-01', to: '2026-01-31', year_opening_entries: true },
    { source: 'imported', role: 'movement', from: '2026-02-01', to: '2026-06-30' },
    { source: 'native', role: 'movement', from: '2026-07-01', to: '2026-07-31', opening_journal: 'left out' }] };
  assert.match(R.basisLabel(crossing, 'en'), /combined — SmartLife before the cutover date \+ books kept here from it \(cutover 2026-07-01\)/);
  assert.deepEqual(R.scopeNotes(crossing, 'en'), [
    'Imported SmartLife ledger — opening balance: 2026-01-01 → 2026-01-31 (that fiscal year\'s opening entry + its movement before the period)',
    'Imported SmartLife ledger — movement: 2026-02-01 → 2026-06-30',
    'Books kept here — movement: 2026-07-01 → 2026-07-31 (without the opening-balance entry)']);
  assert.match(R.scopeNotes(crossing, 'ar')[2], /الدفاتر الممسوكة هنا — حركة: 2026-07-01 → 2026-07-31 \(بدون قيد الأرصدة الافتتاحية\)/);
  const nativeScope = { basis: 'native', mode: 'native', parts: [{ source: 'native', role: 'opening', to: '2026-06-30' }, { source: 'native', role: 'movement', from: '2026-07-01', to: '2026-07-31' }] };
  assert.equal(R.basisLabel(nativeScope, 'ar'), 'الأساس: الدفاتر الممسوكة هنا فقط');
  assert.match(R.scopeNotes(nativeScope, 'en')[0], /opening balance: up to 2026-06-30 \(includes the opening-balance entry\)/);
  for (const mode of ['imported_only', 'before_cutover', 'after_cutover']) for (const lang of ['en', 'ar']) assert.ok(R.basisLabel({ basis: 'combined', mode, parts: [] }, lang).length > 20);
  assert.deepEqual([R.basisLabel(null), R.scopeNotes(null)], ['', []]);
});

test('one table per report feeds the screen, Excel and PDF: every cell key is a column, both languages, and the workbook holds the same figures', async () => {
  const tb = tbOf([row('1101', 'Asset', 100, 50, 20), row('2', 'Liability', -100, 20, 50)]);
  const s = R.buildStatements(tb, tb);
  const tables = {
    'trial-balance': tb, statements: s,
    ledger: R.buildAccountLedger({ date_from: 'a', date_to: 'b', account: { account_code: '12', name: 'R' }, opening: 1, lines: [{ src: 'native', entry_key: 'k', entry_date: 'a', entry_kind: 'invoice', debit: 2, credit: 0 }] }),
    'cash-flow': R.buildCashFlow({ cash_accounts_mapped: 1, cash_accounts: [{ account_code: '1101', name: 'Cash', roles: 'cash', opening: 1, debit: 2, credit: 0, closing: 3 }],
      flows: [{ src: 'native', account_code: '12', name: 'R', account_type: 'Asset', in_chart: true, roles: ['receivables'], amount: 2, entries: 1 }], cash_only_entries: {} }),
    'aging-receivables': R.buildAging({ side: 'sale', as_of: '2026-09-01', documents: [{ doc_key: 'a', source: 'native', native_id: 'n', number: 'I', party: 'P', doc_date: '2026-07-05', due_date: '2026-07-20', total_amount: 5, paid_amount: 0, balance: 5 }] }),
    'aging-payables': R.buildAging({ side: 'purchase', as_of: '2026-09-01', documents: [] }),
    'vat-check': R.buildVatCheck({ available: true, documents: {}, ledger: {} }),
    'cost-centers': R.buildCostCenters({ imported: [], native: { lines_in_period: 0 } }),
    inventory: R.buildInventory({ as_of: '2026-07-31', stock_now: { available: false } }),
    'reconcile-payables': { side: 'payables', as_of: '2026-12-21', rows: [{ account_code: '203010000131', name: 'Map', name_ar: 'ماب', ledger_owed: 0, docs_gross: 108100, docs_credits: 0, docs_net: 108100, doc_count: 2, difference: -108100 }, { account_code: null, ledger_owed: 0, docs_gross: 5, docs_credits: 0, docs_net: 5, doc_count: 1, difference: -5 }],
      totals: { ledger_owed: 0, docs_gross: 108105, docs_credits: 0, docs_net: 108105, difference: -108105, parties: 2, parties_with_difference: 2, documents: 3, documents_without_account: 1 } },
    'allocation-payables': { side: 'payables', as_of: '2026-12-21', proposals: [{ basis: 'ledger_fifo', confidence: 'exact_fifo', account_code: '203010000131', name: 'Map', name_ar: 'ماب', document_number: '1841', document_date: '2026-01-08', document_balance: 54050, proposed: 54050, remaining_after: 0, evidence: 'x', vouchers: [] }], skipped: [{ account_code: '203010000083', name: 'Black', reason: 'advance_held_no_documents', amount: 28500 }], totals: { proposals: 1, proposed: 54050 } },
    'allocation-receivables': { side: 'receivables', as_of: '2026-12-21', proposals: [], skipped: [], totals: { proposals: 0, proposed: 0 } },
    'reconcile-receivables': { side: 'receivables', as_of: '2026-12-21', rows: [], totals: { ledger_owed: 0, docs_gross: 0, docs_credits: 0, docs_net: 0, difference: 0, parties: 0, parties_with_difference: 0, documents: 0, documents_without_account: 0 } },
    'vat-return': { date_from: '2026-01-01', date_to: '2026-01-31', scope: tb.scope, output_code: '20303', input_code: '10207', months: [{ month: '2026-01', output_vat: 15, input_vat: 5 }] }, 'partners-current': tb, depreciation: tb, 'profit-distribution': { ...tb, income_result: 0 },
  };
  assert.deepEqual(Object.keys(tables).sort(), Object.keys(REPORTS).sort(), 'every report on the page has a table');
  for (const [key, data] of Object.entries(tables)) {
    for (const lang of ['en', 'ar']) {
      const t = reportTable(key, data, lang);
      assert.ok(t.title && Array.isArray(t.columns) && Array.isArray(t.rows), `${key} ${lang}`);
      const keys = new Set(t.columns.map(c => c.key));
      for (const r of t.rows) for (const k of Object.keys(r)) assert.ok(k.startsWith('_') || keys.has(k), `${key}: row key ${k} is not a column`);
      for (const section of t.sections || []) { const sk = new Set(section.columns.map(c => c.key)); for (const r of section.rows) for (const c of section.columns) assert.ok(sk.has(c.key) && c.key in r, `${key}: section cell ${c.key}`); }
      if (lang === 'ar') assert.match(t.title, /[؀-ۿ]/, `${key} has an Arabic title`);
    }
  }
  assert.throws(() => reportTable('nope', {}, 'en'), /Unknown report/);

  /* the workbook is the table: same header, same figures as numbers, the check with its value */
  const table = reportTable('trial-balance', tb, 'en');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(await buildTableWorkbook({ table, companyName: 'TEST CO', lang: 'en' }));
  const sheet = wb.worksheets[0];
  const cells = []; sheet.eachRow(r => cells.push(r.values.slice(1)));
  const headerAt = cells.findIndex(r => r[0] === 'Account' && r[1] === 'Name');
  assert.deepEqual(cells[headerAt], table.columns.map(c => c.label));
  assert.deepEqual(cells[headerAt + 1].slice(0, 2).concat(cells[headerAt + 1][3], cells[headerAt + 1][5], cells[headerAt + 1][7]), ['1101', 'N1101', 100, 50, 130]);
  assert.equal(typeof cells[headerAt + 1][3], 'number');
  assert.deepEqual(cells[headerAt + 3][7], 130);
  assert.ok(cells.some(r => r[0] === 'Closing debit = closing credit' && /^holds/.test(r[1])));
  assert.equal(cells[0][0], 'TEST CO');
  const ar = new ExcelJS.Workbook();
  await ar.xlsx.load(await buildTableWorkbook({ table: reportTable('statements', s, 'ar'), companyName: 'TEST CO', lang: 'ar' }));
  assert.equal(ar.worksheets[0].views[0].rightToLeft, true);

  /* the native listings reuse the SmartLife workbook, with their own source line */
  const j = R.buildJournal({ entries: 1, lines: [{ entry_key: 'e', entry_date: '2026-07-05', entry_no: 'JE-1', entry_kind: 'manual', account_code: '1', account_name: 'A', debit: 5, credit: 0 }] });
  const def = native.nativeReportDef('daily-move');
  const lw = new ExcelJS.Workbook();
  await lw.xlsx.load(await buildLedgerWorkbook({ report: def, rows: j.records, totals: totalsFor(def, j.totals), filters: { from: '2026-07-01', to: '2026-07-31' }, companyName: 'TEST CO', sourceLabel: native.NATIVE_SOURCE_LABEL }));
  const lcells = []; lw.worksheets[0].eachRow(r => lcells.push(r.values.slice(1)));
  assert.ok(lcells.some(r => r[0] === 'Source' && r[1] === native.NATIVE_SOURCE_LABEL));
  assert.ok(lcells.some(r => r[0] === 'Date' && r[1] === 'Entry #'));
  const old = new ExcelJS.Workbook();
  await old.xlsx.load(await buildLedgerWorkbook({ report: LEDGER_REPORTS['daily-move'], rows: [], totals: [], filters: {}, companyName: 'X' }));
  const ocells = []; old.worksheets[0].eachRow(r => ocells.push(r.values.slice(1)));
  assert.ok(ocells.some(r => r[0] === 'Source' && /Synchronized SmartERP general ledger/.test(r[1])), 'the SmartLife workbook keeps its source line');
});

test('drill-down list: each line opens its entry', () => {
  const t = entryLinesTable([{ src: 'imported', entry_key: '2003', entry_date: '2026-03-05', entry_no: 'SL-2003', entry_kind: 'catch_receipt', description: 'x', amount: 115 }], 'en', { signed: true });
  assert.deepEqual([t.rows[0]._drill, t.rows[0].kind, t.columns.some(c => c.key === 'amount'), t.columns.some(c => c.key === 'debit')], [{ type: 'entry', src: 'imported', key: '2003' }, 'Receipt voucher (SmartLife)', true, false]);
  assert.equal(entryLinesTable([{ src: 'native', entry_key: 'k', entry_kind: 'manual', debit: 5, credit: 0 }], 'ar').rows[0].kind, 'قيد يومية');
});

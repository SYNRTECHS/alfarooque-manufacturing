'use strict';

/* Receivables / payables ageing, the arithmetic (lib/ageing.js). Every figure asserted here is made up and worked out
   by hand beside the fixture. The database side (totals equal to the statements) is in ageing.db.test.js. */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SIDES, AGE_BUCKETS, toHalalas, fromHalalas, formatHalalas, dayNumber, bucketOfDays, ageOf,
  buildAgeing, filterAgeing, parseAgeingQuery, ageingNotes, ageingTable,
} = require('./ageing');
const { buildAging } = require('./bookReports');
const { balanceBreakdown } = require('./balanceBreakdown');

const AS_OF = '2026-12-14';
/* A date `days` before (or, negative, after) the as-of date. */
const back = days => new Date(Date.UTC(2026, 11, 14) - days * 86400000).toISOString().slice(0, 10);
const doc = (over = {}) => ({ doc_key: `smartlife:${over.number || 'X'}`, source: 'smartlife', native_id: null, external_id: over.number || 'X', number: 'X', party: 'Acme',
  doc_date: '2026-01-01', due_date: null, currency: 'SAR', total_amount: 100, paid_amount: 0, balance: 100, status: 'Unpaid', settled_here: 0, ...over });
const raw = (documents, side = 'sale') => ({ side, as_of: AS_OF, cutover_date: '2026-12-01', documents });

/* ── Money ─────────────────────────────────────────────────────────────────────────────────────────────────────── */

test('an amount becomes whole halalas, rounded half away from zero, without binary fractions', () => {
  for (const [input, halalas] of [
    [0, 0], ['0.00', 0], [null, 0], [undefined, 0], ['', 0], [-0, 0],
    [499.99, 49999], ['499.99', 49999], [3.5, 350], ['1000', 100000], [0.1, 10], [0.07, 7], [1.1, 110],
    ['300.0050', 30001], ['200.0049', 20000], ['-115.005', -11501], ['-115.0049', -11500], [-40, -4000],
    ['0.005', 1], ['0.0049', 0], ['-0.005', -1], [1e-7, 0], ['12345678901.23', 1234567890123],
  ]) assert.equal(toHalalas(input), halalas, String(input));
  assert.throws(() => toHalalas('abc'), TypeError);
  assert.throws(() => toHalalas('  '), TypeError);
  assert.throws(() => toHalalas(Infinity), TypeError);
  assert.throws(() => toHalalas('1e30'), RangeError);
  /* 0.1 + 0.2 is not 0.3 in binary; in halalas it is. */
  assert.notEqual(0.1 + 0.2, 0.3);
  assert.equal(fromHalalas(toHalalas(0.1) + toHalalas(0.2)), 0.3);
  assert.deepEqual([formatHalalas(123456), formatHalalas(-5), formatHalalas(0), formatHalalas(-11501)], ['1234.56', '-0.05', '0.00', '-115.01']);
});

/* ── Age ───────────────────────────────────────────────────────────────────────────────────────────────────────── */

test('bucket boundaries: 0, 1, 30, 31, 60, 61, 90 and 91 days overdue', () => {
  for (const [days, bucket] of [[-400, 'not_due'], [-1, 'not_due'], [0, 'not_due'], [1, 'd1_30'], [30, 'd1_30'], [31, 'd31_60'], [60, 'd31_60'],
    [61, 'd61_90'], [90, 'd61_90'], [91, 'd90_plus'], [4000, 'd90_plus']]) {
    assert.equal(bucketOfDays(days), bucket, `${days} days`);
    assert.deepEqual(ageOf({ due_date: back(days), doc_date: '2020-01-01' }, AS_OF), { aged_from: 'due', days, bucket }, `due ${days} days ago`);
  }
  /* Whole days, also across the end of a month, of a leap February and of a year. */
  assert.equal(dayNumber('2024-03-01') - dayNumber('2024-02-28'), 2);
  assert.equal(dayNumber('2027-01-01') - dayNumber('2026-12-31'), 1);
  assert.equal(ageOf({ due_date: '2026-11-14' }, AS_OF).days, 30);
  assert.equal(ageOf({ due_date: '2026-11-13' }, AS_OF).bucket, 'd31_60');
});

test('overdue runs from the due date; without one, from the document date; with neither the document is not aged', () => {
  assert.deepEqual(ageOf({ due_date: back(10), doc_date: back(200) }, AS_OF), { aged_from: 'due', days: 10, bucket: 'd1_30' }, 'the due date wins');
  assert.deepEqual(ageOf({ due_date: null, doc_date: back(45) }, AS_OF), { aged_from: 'document', days: 45, bucket: 'd31_60' });
  assert.deepEqual(ageOf({ due_date: '', doc_date: back(0) }, AS_OF), { aged_from: 'document', days: 0, bucket: 'not_due' });
  assert.deepEqual(ageOf({ doc_date: back(-3) }, AS_OF), { aged_from: 'document', days: -3, bucket: 'not_due' });
  assert.deepEqual(ageOf({ due_date: null, doc_date: null }, AS_OF), { aged_from: null, days: null, bucket: 'undated' });
  assert.deepEqual(ageOf({ due_date: '2026-02-30', doc_date: '31/12/2026' }, AS_OF), { aged_from: null, days: null, bucket: 'undated' }, 'a date that is not a date is no date');
  assert.deepEqual(ageOf({ due_date: 'soon', doc_date: back(91) }, AS_OF), { aged_from: 'document', days: 91, bucket: 'd90_plus' }, 'an unreadable due date falls back to the document date');
  assert.equal(ageOf({ due_date: '2026-12-01T00:00:00+00:00' }, AS_OF).days, 13, 'a timestamp is read by its date');
});

/* ── The report ────────────────────────────────────────────────────────────────────────────────────────────────── */

/* Acme     A1 400.00 due 70 days ago (61–90) · A2 107.00 due in 6 days (not due) · A3 207.00 no due date, dated 4 days ago (1–30)
            A4 -15.00 a credit · written three ways: 'Acme', '  ACME ', 'acme'
   Beta     B1  50.00 due 14 days ago (1–30) · B2 0.004 rounds to nothing
   Gamma    G1 -40.00 a credit only
   (blank)  U1  20.00 no dates at all (No date)
   Zeta     Z1 714.00 due 91 days ago (over 90)            same total owed as Acme: the name decides the order
   Owed: not due 107 · 1–30 257 · 31–60 0 · 61–90 400 · over 90 714 · no date 20 = 1,498.00; credits -55.00; balance 1,443.00 */
function fixture() {
  return raw([
    doc({ number: 'A1', party: 'Acme', due_date: back(70), doc_date: back(100), total_amount: 1000, paid_amount: 600, balance: 400 }),
    doc({ number: 'A2', party: '  ACME ', due_date: back(-6), doc_date: back(12), total_amount: 207, paid_amount: 100, balance: 107, source: 'native', doc_key: 'native:11111111-1111-4111-8111-111111111111' }),
    doc({ number: 'A3', party: 'Acme', due_date: null, doc_date: back(4), total_amount: 207, paid_amount: 0, balance: 207 }),
    doc({ number: 'A4', party: 'acme', due_date: back(300), doc_date: back(330), total_amount: -15, paid_amount: 0, balance: -15 }),
    doc({ number: 'B1', party: 'Beta', due_date: back(14), doc_date: back(44), total_amount: 50, paid_amount: 0, balance: 50 }),
    doc({ number: 'B2', party: 'Beta', due_date: back(14), balance: '0.004' }),
    doc({ number: 'G1', party: 'Gamma', due_date: back(500), doc_date: back(500), total_amount: -40, paid_amount: 0, balance: -40 }),
    doc({ number: 'U1', party: null, due_date: null, doc_date: null, total_amount: null, paid_amount: null, balance: 20 }),
    doc({ number: 'Z1', party: 'Zeta', due_date: back(91), doc_date: back(121), total_amount: 714, paid_amount: 0, balance: 714 }),
  ]);
}

test('parties with their buckets and totals; a credit is never netted into a bucket; largest total owed first, then name', () => {
  const report = buildAgeing(fixture());
  assert.deepEqual([report.side, report.as_of, report.cutover_date, report.q, report.has_credits], ['customer', AS_OF, '2026-12-01', '', true]);
  assert.deepEqual(report.buckets, [...AGE_BUCKETS, 'undated'], 'the "No date" column is there because one document needs it');
  assert.deepEqual(report.parties.map(p => [p.party, p.party_key, p.documents, p.credit_documents, p.not_due, p.d1_30, p.d31_60, p.d61_90, p.d90_plus, p.undated, p.overdue, p.owed, p.credits, p.balance]), [
    ['Acme', 'acme', 3, 1, 107, 207, 0, 400, 0, 0, 607, 714, -15, 699],
    ['Zeta', 'zeta', 1, 0, 0, 0, 0, 0, 714, 0, 714, 714, 0, 714],
    ['Beta', 'beta', 1, 0, 0, 50, 0, 0, 0, 0, 50, 50, 0, 50],
    ['', '', 1, 0, 0, 0, 0, 0, 0, 20, 0, 20, 0, 20],
    ['Gamma', 'gamma', 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, -40, -40],
  ]);
  assert.deepEqual(report.totals, {
    parties: 5, documents: 6, credit_documents: 2, aged_from_document: 1, undated_documents: 1, unnamed_documents: 1,
    not_due: 107, d1_30: 257, d31_60: 0, d61_90: 400, d90_plus: 714, undated: 20, overdue: 1371, owed: 1498, credits: -55, balance: 1443,
  });
  assert.equal(report.all, report.totals);
  /* The buckets add up to the total owed, and total owed + credits is the balance: in every row and in the total. */
  for (const row of [...report.parties, report.totals]) {
    assert.equal(toHalalas(row.owed), report.buckets.reduce((t, b) => t + toHalalas(row[b]), 0));
    assert.equal(toHalalas(row.balance), toHalalas(row.owed) + toHalalas(row.credits));
  }
  /* The documents of a party: oldest first; number, dates, total, paid, owed, days overdue and where it stands. */
  assert.deepEqual(report.parties[0].docs.map(d => [d.number, d.due_date, d.aged_from, d.days, d.days_overdue, d.bucket, d.total, d.paid, d.owed]), [
    ['A4', back(300), null, null, null, 'credit', -15, 0, -15],
    ['A1', back(70), 'due', 70, 70, 'd61_90', 1000, 600, 400],
    ['A2', back(-6), 'due', -6, 0, 'not_due', 207, 100, 107],
    ['A3', null, 'document', 4, 4, 'd1_30', 207, 0, 207],
  ]);
  assert.deepEqual(report.parties[0].docs.map(d => d.href), ['/smartlife/sales-invoices/A4/print', '/smartlife/sales-invoices/A1/print',
    '/invoices/11111111-1111-4111-8111-111111111111', '/smartlife/sales-invoices/A3/print']);
  const unnamed = report.parties[3].docs[0];
  assert.deepEqual([unnamed.total, unnamed.paid, unnamed.owed, unnamed.bucket, unnamed.days], [null, null, 20, 'undated', null], 'a missing total stays missing; it is not shown as zero');
  assert.equal(report.parties.some(p => p.docs.some(d => d.number === 'B2')), false, 'a balance that rounds to 0.00 is not an open document');
  assert.equal(JSON.stringify(report).includes('_h'), false, 'no working field leaves the module');
});

test('the same input gives the same output in the same order, whatever order the database returned the rows in', () => {
  const a = buildAgeing(fixture());
  const reversed = fixture(); reversed.documents.reverse();
  assert.deepEqual(buildAgeing(reversed), a);
  assert.deepEqual(buildAgeing(fixture()), a);
});

test('the name shown is the one most documents carry; on a tie the first in text order', () => {
  const names = docs => buildAgeing(raw(docs)).parties.map(p => p.party);
  assert.deepEqual(names([doc({ number: '1', party: 'acme co' }), doc({ number: '2', party: 'Acme Co' }), doc({ number: '3', party: ' Acme Co ' })]), ['Acme Co']);
  assert.deepEqual(names([doc({ number: '1', party: 'acme co' }), doc({ number: '2', party: 'ACME CO' })]), ['ACME CO']);
  /* Spaces around a name are ignored and nothing else is, exactly as the statements key a party (lower(btrim(name))). */
  assert.deepEqual(buildAgeing(raw([doc({ number: '1', party: '  Acme Co  ' }), doc({ number: '2', party: 'Acme  Co' }), doc({ number: '3', party: 'Acme Co\t' })])).parties.map(p => p.party_key),
    ['acme  co', 'acme co', 'acme co\t']);
});

test('totals are exact: three thousand documents of 0.10 are 300.00, and the report agrees with the two existing definitions', () => {
  const many = raw(Array.from({ length: 3000 }, (_, i) => doc({ number: `N${i}`, party: `P${i % 7}`, due_date: back(i % 120), balance: 0.1, total_amount: 0.1 })));
  let float = 0; for (let i = 0; i < 3000; i++) float += 0.1;
  assert.notEqual(float, 300, 'adding the same amounts as binary fractions drifts');
  const report = buildAgeing(many);
  assert.deepEqual([report.totals.owed, report.totals.balance, report.totals.documents, report.totals.parties], [300, 300, 3000, 7]);
  assert.equal(report.buckets.reduce((t, b) => t + toHalalas(report.totals[b]), 0), 30000);

  /* The Books Reports aging (lib/bookReports.js) and the one definition of receivables (lib/balanceBreakdown.js). */
  const source = fixture();
  const mine = buildAgeing(source).totals;
  const books = buildAging(source).totals;
  const breakdown = balanceBreakdown(source.documents, 'balance');
  assert.deepEqual([mine.owed, mine.credits, mine.balance], [books.gross, books.credits, books.net]);
  assert.deepEqual([mine.owed, mine.credits, mine.balance, mine.documents, mine.credit_documents], [breakdown.gross, breakdown.credits, breakdown.net, breakdown.openCount, breakdown.creditCount]);
});

test('a supplier report reads the same rows; an unknown side or a bad date is refused', () => {
  const report = buildAgeing(raw([doc({ number: 'B9', party: 'Wood Supplier', due_date: back(31), balance: 300, doc_key: 'native:22222222-2222-4222-8222-222222222222', source: 'native' })], 'purchase'));
  assert.deepEqual([report.side, report.totals.d31_60, report.totals.owed, report.has_credits, report.buckets], ['supplier', 300, 300, false, AGE_BUCKETS]);
  assert.equal(report.parties[0].docs[0].href, '/bills/22222222-2222-4222-8222-222222222222');
  assert.throws(() => buildAgeing({ side: 'payroll', as_of: AS_OF, documents: [] }), /Unknown ageing side/);
  assert.throws(() => buildAgeing({ side: 'sale', as_of: '14/12/2026', documents: [] }), /as-of date/);
  const empty = buildAgeing(raw([]));
  assert.deepEqual([empty.parties, empty.totals.owed, empty.totals.balance, empty.totals.parties, empty.buckets], [[], 0, 0, 0, AGE_BUCKETS]);
});

/* ── Search ────────────────────────────────────────────────────────────────────────────────────────────────────── */

test('the search keeps the parties whose name contains the text, with their totals; the totals of all parties stay beside them', () => {
  const report = buildAgeing(fixture());
  const found = filterAgeing(report, '  ETA ');
  assert.deepEqual([found.q, found.parties.map(p => p.party)], ['eta', ['Zeta', 'Beta']]);
  assert.deepEqual([found.totals.parties, found.totals.owed, found.totals.d1_30, found.totals.d90_plus, found.totals.credits, found.totals.balance], [2, 764, 50, 714, 0, 764]);
  assert.equal(found.all, report.totals, 'all parties: unchanged');
  assert.deepEqual(found.buckets, report.buckets, 'the columns do not move while searching');
  assert.equal(report.parties.length, 5, 'the report searched is not changed');
  assert.deepEqual(filterAgeing(report, '').parties, report.parties);
  assert.deepEqual(filterAgeing(report, null).totals, report.totals);
  const none = filterAgeing(report, 'no such party');
  assert.deepEqual([none.parties, none.totals.parties, none.totals.owed, none.totals.balance], [[], 0, 0, 0]);
  assert.equal(filterAgeing(report, '%').parties.length, 0, 'a wildcard is searched for as text');
});

test('the request: as_of must be a real date when given; q is trimmed and capped', () => {
  const q = text => parseAgeingQuery(new URLSearchParams(text));
  assert.deepEqual(q(''), { as_of: null, q: '' });
  assert.deepEqual(q('as_of=2026-12-14&q=%20Acme%20'), { as_of: '2026-12-14', q: 'Acme' });
  for (const bad of ['as_of=14/12/2026', 'as_of=2026-02-30', 'as_of=2026-13-01', 'as_of=today', "as_of=2026-12-14';drop"]) assert.equal(typeof q(bad).error, 'string', bad);
  assert.equal(q(`q=${'x'.repeat(500)}`).q.length, 120);
  assert.deepEqual(parseAgeingQuery({ as_of: '2026-01-31' }), { as_of: '2026-01-31', q: '' });
});

/* ── Words and the Excel table ─────────────────────────────────────────────────────────────────────────────────── */

test('each source limit is said once, in both languages, and only where it applies', () => {
  const full = ageingNotes(buildAgeing(fixture()), 'en');
  assert.equal(full.length, 7);
  assert.match(full[0], /before 2026-12-01/);
  assert.match(full[1], /does not undo payments recorded after it/);
  assert.match(full[2], /opening balances .* not included/);
  assert.match(full[3], /^1 open document\(s\) have no due date and are aged from their document date\.$/);
  assert.match(full[4], /^1 open document\(s\) have neither a due date nor a document date/);
  assert.match(full[5], /^2 document\(s\) carry a credit balance/);
  assert.match(full[6], /^1 document\(s\) have no party name/);
  const plain = buildAgeing(raw([doc({ due_date: back(5) })]));
  assert.equal(ageingNotes(plain, 'en').length, 3, 'nothing is said about limits that do not apply');
  assert.match(ageingNotes({ ...plain, cutover_date: null }, 'en')[0], /SmartLife documents only/);
  const arabic = ageingNotes(buildAgeing(fixture()), 'ar');
  assert.equal(arabic.length, 7);
  for (const line of arabic) assert.match(line, /[؀-ۿ]/);
  /* While searching, the notes still describe the whole report. */
  assert.equal(ageingNotes(filterAgeing(buildAgeing(fixture()), 'beta'), 'en').length, 7);
});

test('the Excel table holds exactly the rows of the report: parties, total, and every document behind them', () => {
  const report = buildAgeing(fixture());
  const table = ageingTable(report, 'en');
  assert.deepEqual([table.title, table.period, table.empty], ['Receivables ageing', `As of ${AS_OF}`, false]);
  assert.deepEqual(table.columns.map(c => c.key), ['party', 'documents', 'not_due', 'd1_30', 'd31_60', 'd61_90', 'd90_plus', 'undated', 'owed', 'credits', 'balance']);
  assert.deepEqual(table.rows.map(r => [r.party, r.documents, r.owed, r.credits, r.balance]),
    [['Acme', 4, 714, -15, 699], ['Zeta', 1, 714, 0, 714], ['Beta', 1, 50, 0, 50], ['(no name)', 1, 20, 0, 20], ['Gamma', 1, 0, -40, -40], ['Total', 8, 1498, -55, 1443]]);
  assert.equal(table.rows[table.rows.length - 1]._kind, 'total');
  const docs = table.sections[0].rows;
  assert.equal(docs.length, 8);
  assert.equal(docs.reduce((t, d) => t + toHalalas(d.owed), 0), toHalalas(report.totals.balance), 'the documents add up to the balance');
  assert.deepEqual(docs.filter(d => d.party === 'Acme').map(d => [d.number, d.source, d.days_overdue, d.aged_from, d.bucket]),
    [['A4', 'SmartLife', null, '', 'Credit'], ['A1', 'SmartLife', 70, 'Due date', '61–90 days'], ['A2', 'Alfarooque', 0, 'Due date', 'Not due'], ['A3', 'SmartLife', 4, 'Document date', '1–30 days']]);
  assert.deepEqual(table.notes, ageingNotes(report, 'en'));

  /* Searched: the same rows as the screen, and the file says so. No credit in sight still keeps the columns. */
  const searched = ageingTable(filterAgeing(report, 'zeta'), 'ar');
  assert.deepEqual(searched.rows.map(r => [r.party, r.owed]), [['Zeta', 714], ['الإجمالي', 714]]);
  assert.match(searched.notes[0], /zeta/);
  assert.equal(searched.title, SIDES.customer.title[1]);
  /* Without credits or undated documents the extra columns are not there. */
  const simple = ageingTable(buildAgeing(raw([doc({ due_date: back(5) })], 'purchase')), 'en');
  assert.deepEqual(simple.columns.map(c => c.key), ['party', 'documents', ...AGE_BUCKETS, 'owed']);
  assert.equal(simple.title, 'Payables ageing');
  assert.equal(ageingTable(buildAgeing(raw([])), 'en').empty, true);
});

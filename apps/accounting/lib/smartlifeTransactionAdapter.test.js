'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getDailyMove, getReceipts, getCashReceipts } = require('./smartlifeTransactionAdapter');

/* In-memory stand-in for the two synchronized ledger tables: only the
   PostgREST calls the adapter makes. `hasPostingStatus: false` behaves like
   a database without supabase/erp-schema-v02-journal-status.sql — any
   reference to the column is answered with Postgres' "undefined column". */
function ledgerDb({ entries, lines, hasPostingStatus = true }) {
  const tables = {
    erp_smartlife_journal_entries: entries.map(e => ({ tenant_id: 'alfarooque', source_system: 'smartlife', entry_seq: Number(e.entry_id), branch_id: '1', branch_name: 'Main', fiscal_year: e.entry_date.slice(0, 4), ...e })),
    erp_smartlife_journal_lines: lines.map(l => ({ tenant_id: 'alfarooque', source_system: 'smartlife', account_number: '1', account_name: 'A', ...l })),
  };
  const calls = { missingColumn: 0, entryPages: 0 };
  const missing = { data: null, count: null, error: { code: '42703', message: 'column erp_smartlife_journal_entries.posting_status does not exist' } };
  return {
    calls,
    from(table) {
      return {
        select(columns, options = {}) {
          const filters = []; const orders = []; let range = null; let touchesStatus = /posting_status/.test(columns);
          const api = {
            eq(column, value) { if (column === 'posting_status') touchesStatus = true; filters.push(row => String(row[column]) === String(value)); return api; },
            in(column, values) { const set = new Set(values.map(String)); filters.push(row => set.has(String(row[column]))); return api; },
            gte(column, value) { filters.push(row => String(row[column]) >= String(value)); return api; },
            lte(column, value) { filters.push(row => String(row[column]) <= String(value)); return api; },
            or(expression) {
              assert.equal(expression, 'posting_status.is.null,posting_status.neq.unposted');
              touchesStatus = true;
              filters.push(row => row.posting_status == null || row.posting_status !== 'unposted');
              return api;
            },
            order(column, { ascending = true } = {}) { orders.push([column, ascending]); return api; },
            range(from, to) { range = [from, to]; return api; },
            then(resolve, reject) {
              return Promise.resolve().then(() => {
                if (touchesStatus && !hasPostingStatus) { calls.missingColumn += 1; return missing; }
                let rows = tables[table].filter(row => filters.every(f => f(row)));
                if (options.head) return { data: null, count: rows.length, error: null };
                for (const [column, ascending] of orders.slice().reverse()) {
                  rows = rows.slice().sort((a, b) => (typeof a[column] === 'number' ? a[column] - b[column] : String(a[column]).localeCompare(String(b[column]))) * (ascending ? 1 : -1));
                }
                if (table === 'erp_smartlife_journal_entries') calls.entryPages += 1;
                if (range) rows = rows.slice(range[0], range[1] + 1);
                return { data: rows.map(row => (hasPostingStatus ? row : (({ posting_status, ...rest }) => rest)(row))), error: null };
              }).then(resolve, reject);
            },
          };
          return api;
        },
      };
    },
  };
}

const pair = (entryId, amount) => [
  { entry_id: entryId, line_index: 0, side: 'debit', value: amount },
  { entry_id: entryId, line_index: 1, side: 'credit', value: amount },
];

function sample() {
  return {
    entries: [
      { entry_id: '1', entry_number: 'J1', entry_date: '2025-03-01', entry_type: 'manual', posting_status: 'posted' },
      { entry_id: '2', entry_number: 'J2', entry_date: '2025-03-02', entry_type: 'manual', posting_status: 'unposted' },
      { entry_id: '3', entry_number: 'J3', entry_date: '2025-03-03', entry_type: 'receipt', posting_status: null },
      { entry_id: '4', entry_number: 'J4', entry_date: '2025-03-04', entry_type: 'receipt', posting_status: 'unposted' },
      { entry_id: '5', entry_number: 'J5', entry_date: '2025-03-05', entry_type: 'catch_receipt', posting_status: 'posted' },
    ],
    lines: [...pair('1', 100), ...pair('2', 70000), ...pair('3', 40.5), ...pair('4', 900), ...pair('5', 12)],
  };
}

test('Daily Move leaves out draft (unposted) entries and says how many', async () => {
  const result = await getDailyMove(ledgerDb(sample()), { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual([...new Set(result.records.map(r => r.transaction_id))], ['1', '3', '5']);
  assert.equal(result.totals.entries, 3);
  assert.equal(result.totals.debit, 152.5, 'the 70,000 and 900 drafts are not ledger movement');
  assert.equal(result.totals.credit, 152.5);
  assert.equal(result.totals.net, 0);
  assert.equal(result.unposted_excluded, 2);
});

test('an entry whose posting state the source did not report is kept, never treated as a draft', async () => {
  const result = await getReceipts(ledgerDb(sample()), { from: '2025-01-01', to: '2025-12-31' });
  assert.deepEqual(result.records.map(r => r.receipt_id), ['3']);
  assert.equal(result.totals.amount, 40.5);
  assert.equal(result.unposted_excluded, 1);
  const cash = await getCashReceipts(ledgerDb(sample()), {});
  assert.deepEqual(cash.records.map(r => r.receipt_id), ['5']);
  assert.equal(cash.unposted_excluded, 0);
});

test('a period that holds only drafts is empty, not an error', async () => {
  const data = sample();
  const result = await getDailyMove(ledgerDb(data), { from: '2025-03-02', to: '2025-03-02' });
  assert.equal(result.records.length, 0);
  assert.equal(result.totals.debit, 0);
  assert.equal(result.unposted_excluded, 1);
});

test('without the posting_status column the reports work as before', async () => {
  const db = ledgerDb({ ...sample(), hasPostingStatus: false });
  const result = await getDailyMove(db, { from: '2025-01-01', to: '2025-12-31' });
  assert.equal(result.totals.entries, 5, 'nothing can be told apart, so nothing is left out');
  assert.equal(result.totals.debit, 71052.5);
  assert.equal(result.unposted_excluded, null, 'unknown is reported as unknown, not as 0');
  assert.equal(db.calls.missingColumn, 1, 'the missing column costs one extra request, then the plain query is used');
});

test('the fallback restarts from the first page of a long period', async () => {
  const entries = Array.from({ length: 2300 }, (_, i) => ({ entry_id: String(i + 1), entry_number: `J${i + 1}`, entry_date: '2025-06-01', entry_type: 'manual', posting_status: null }));
  const lines = entries.flatMap(e => pair(e.entry_id, 1));
  const db = ledgerDb({ entries, lines, hasPostingStatus: false });
  const result = await getDailyMove(db, { from: '2025-01-01', to: '2025-12-31' });
  assert.equal(result.totals.entries, 2300);
  assert.equal(result.totals.debit, 2300);
  assert.equal(db.calls.entryPages, 3);
});

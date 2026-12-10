'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { __testables, syncJournalEntries, upsertEntries, readJournalEntry } = require('./journalEntries');
const { clearSmartErpTokenForTests } = require('./integrationPlatform');
const { normalizeEntry, normalizeLines, normalizeSide, postingStatusOf } = __testables;

/* Real SmartERP payload shape (entry 10202, verified live against the
   company's own ledger — values kept, nothing invented). */
const REAL_ENTRY = {
  id: '10202', related_id: '3463', date: '2026-08-19',
  description: 'partial settlement', confirm_by: '4', created_by: '0',
  modified_by: '0', date_time: '2026-08-19 10:52:59', updated_at: null,
  number: '20260003733', type: 'receipt', branch_id: '1', year: '2026',
  branch_name: 'Factory Store', editable: 1, none_editable_note: '',
  reference_number: '1412',
  details: [
    { account_id: 241, type: 'debit', value: 5000, branch_id: 1, account_num: 203010000036, name: 'Customer A', cost_center_id: 0, cost_center_name: '', cost_center_number: 0, statement: 'partial settlement' },
    { account_id: 447, type: 'credite', value: 5000, branch_id: 1, account_num: 10302002, name: 'Purchases Fund', cost_center_id: 0, cost_center_name: '', cost_center_number: 0, statement: 'partial settlement' },
  ],
  files: [],
};

test("normalizes SmartERP's 'credite' spelling to credit", () => {
  assert.equal(normalizeSide('credite'), 'credit');
  assert.equal(normalizeSide('credit'), 'credit');
  assert.equal(normalizeSide('debit'), 'debit');
  assert.equal(normalizeSide(''), 'unknown');
});

test('normalizes a real journal entry header without altering reported values', () => {
  const row = normalizeEntry(REAL_ENTRY);
  assert.equal(row.entry_id, '10202');
  assert.equal(row.entry_number, '20260003733');
  assert.equal(row.entry_date, '2026-08-19');
  assert.equal(row.entry_type, 'receipt');
  assert.equal(row.reference_number, '1412');
  assert.equal(row.branch_id, '1');
  assert.equal(row.fiscal_year, '2026');
  assert.equal(row.related_id, '3463');
  assert.equal(row.tenant_id, 'alfarooque');
  assert.equal(row.source_system, 'smartlife');
  assert.deepEqual(row.raw_payload, REAL_ENTRY);
});

test('only sets a timestamp when SmartERP actually reported a time', () => {
  assert.ok(normalizeEntry(REAL_ENTRY).entry_datetime.startsWith('2026-08-19T10:52:59'));
  const dateOnly = normalizeEntry({ ...REAL_ENTRY, date_time: '2026-08-19' });
  assert.equal(dateOnly.entry_datetime, null, 'a date with no time must not become a fabricated midnight timestamp');
});

test('normalizes every detail line with its real account and side', () => {
  const lines = normalizeLines(REAL_ENTRY);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].side, 'debit');
  assert.equal(lines[0].value, 5000);
  assert.equal(lines[0].account_number, '203010000036');
  assert.equal(lines[0].account_name, 'Customer A');
  assert.equal(lines[0].line_index, 0);
  assert.equal(lines[1].side, 'credit');
  assert.equal(lines[1].account_number, '10302002');
  assert.equal(lines[1].line_index, 1);
  /* Debits must equal credits on a balanced entry — asserted, not assumed. */
  const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + l.value, 0);
  const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + l.value, 0);
  assert.equal(debit, credit);
});

test('rejects an entry with no id and never invents one', () => {
  assert.equal(normalizeEntry({ number: 'x', details: [] }), null);
  assert.deepEqual(normalizeLines({ details: [{ type: 'debit', value: 1 }] }), []);
});

test('empty strings become null rather than empty-string data', () => {
  const row = normalizeEntry({ ...REAL_ENTRY, description: '', reference_number: '' });
  assert.equal(row.description, null);
  assert.equal(row.reference_number, null);
  const lines = normalizeLines({ ...REAL_ENTRY, details: [{ type: 'debit', value: 5, cost_center_name: '' }] });
  assert.equal(lines[0].cost_center_name, null);
});

/* ═══════════════════════════════════════════════════════════════════════
   Ledger copy = SmartERP for the walked range.
   A stubbed SmartERP (a Map of id -> entry, in the verified get_entry
   shape) and an in-memory stand-in for the two tables. No network, no
   database, no real figures.
   ═══════════════════════════════════════════════════════════════════════ */

const ENTRIES = 'erp_smartlife_journal_entries';
const LINES = 'erp_smartlife_journal_lines';

/* Minimal PostgREST-style client: just the calls journalEntries.js makes.
   `withRpc: false` answers the replace function as "not found", which is
   what a database without erp-schema-v02 does. */
function fakeDb({ withRpc = true } = {}) {
  const tables = { [ENTRIES]: [], [LINES]: [] };
  const stats = { rpcCalls: 0, rpcMissing: 0, tableWrites: 0, failNextRpc: null };
  const keyFor = table => (table === ENTRIES ? row => row.entry_id : row => `${row.entry_id}|${row.line_index}`);
  const withSeq = row => ({ ...row, entry_seq: Number(row.entry_id) });
  const cmp = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b)));

  function query(table, op, payload) {
    const filters = []; const orders = []; let limit = null; let range = null; let single = false;
    function run() {
      let rows = tables[table].map(row => (table === ENTRIES ? withSeq(row) : { ...row }));
      rows = rows.filter(row => filters.every(f => f(row)));
      if (op === 'delete') {
        const doomed = new Set(rows.map(keyFor(table)));
        tables[table] = tables[table].filter(row => !doomed.has(keyFor(table)(row)));
        stats.tableWrites += 1;
        return { data: null, error: null };
      }
      for (const [column, ascending] of orders.slice().reverse()) rows.sort((a, b) => cmp(a[column], b[column]) * (ascending ? 1 : -1));
      if (range) rows = rows.slice(range[0], range[1] + 1);
      if (limit != null) rows = rows.slice(0, limit);
      return single ? { data: rows[0] || null, error: null } : { data: rows, error: null };
    }
    const api = {
      eq(column, value) { filters.push(row => String(row[column]) === String(value)); return api; },
      not(column) { filters.push(row => row[column] !== null && row[column] !== undefined); return api; },
      in(column, values) { const set = new Set(values.map(String)); filters.push(row => set.has(String(row[column]))); return api; },
      gte(column, value) { filters.push(row => Number(row[column]) >= Number(value)); return api; },
      lte(column, value) { filters.push(row => Number(row[column]) <= Number(value)); return api; },
      lt(column, value) { filters.push(row => Number(row[column]) < Number(value)); return api; },
      order(column, { ascending = true } = {}) { orders.push([column, ascending]); return api; },
      limit(count) { limit = count; return api; },
      range(from, to) { range = [from, to]; return api; },
      maybeSingle() { single = true; return api; },
      then(resolve, reject) { return Promise.resolve().then(run).then(resolve, reject); },
    };
    return api;
  }

  function upsert(table, rows) {
    const key = keyFor(table);
    for (const row of rows) {
      const index = tables[table].findIndex(existing => key(existing) === key(row));
      if (index >= 0) tables[table][index] = { ...tables[table][index], ...row }; else tables[table].push({ ...row });
    }
    stats.tableWrites += 1;
    return Promise.resolve({ data: null, error: null });
  }

  /* Same contract as the SQL function: all-or-nothing, lines replaced with
     their entry, a stored posting_status kept when none is reported. */
  function replaceRpc({ p_entries: entries, p_lines: lines, p_remove_entry_ids: removeIds }) {
    const ids = new Set(entries.map(e => e.entry_id));
    if (lines.some(line => !ids.has(line.entry_id))) return { data: null, error: { code: 'P0001', message: 'a line belongs to an entry that is not in this batch' } };
    const drop = new Set([...ids, ...removeIds]);
    tables[LINES] = tables[LINES].filter(line => !drop.has(line.entry_id));
    tables[ENTRIES] = tables[ENTRIES].filter(entry => !removeIds.includes(entry.entry_id));
    for (const entry of entries) {
      const index = tables[ENTRIES].findIndex(existing => existing.entry_id === entry.entry_id);
      if (index >= 0) tables[ENTRIES][index] = { ...tables[ENTRIES][index], ...entry, posting_status: entry.posting_status ?? tables[ENTRIES][index].posting_status ?? null };
      else tables[ENTRIES].push({ ...entry });
    }
    tables[LINES].push(...lines.map(line => ({ ...line })));
    return { data: { entries_written: entries.length }, error: null };
  }

  return {
    tables, stats,
    from(table) {
      return {
        select: () => query(table, 'select'),
        delete: () => query(table, 'delete'),
        upsert: rows => upsert(table, rows),
      };
    },
    async rpc(name, args) {
      if (!withRpc) { stats.rpcMissing += 1; return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name} in the schema cache` } }; }
      stats.rpcCalls += 1;
      if (stats.failNextRpc) { const error = stats.failNextRpc; stats.failNextRpc = null; return { data: null, error }; }
      return replaceRpc(args);
    },
  };
}

function erpEntry(id, lines, extra = {}) {
  return {
    id: String(id), related_id: null, date: '2026-03-01', description: `entry ${id}`, confirm_by: '4', created_by: '4',
    date_time: '2026-03-01 09:00:00', number: `2026${String(id).padStart(7, '0')}`, type: 'manual', branch_id: '1',
    year: '2026', branch_name: 'Main', reference_number: '',
    details: lines.map(([type, value, accountId]) => ({ account_id: accountId, type, value, branch_id: 1, account_num: 1000 + accountId, name: `Account ${accountId}`, cost_center_id: 0, cost_center_name: '', cost_center_number: 0, statement: '' })),
    files: [], ...extra,
  };
}

/* Stubbed SmartERP: `entries` is what the ERP holds right now. */
function stubErp(initial = []) {
  const entries = new Map(initial.map(entry => [Number(entry.id), entry]));
  const state = { entries, reads: [], failIds: new Set(), answerNothing: false };
  state.reader = async (_sb, id) => {
    state.reads.push(Number(id));
    if (state.failIds.has(Number(id))) throw Object.assign(new Error('SmartERP returned HTTP 502.'), { status: 502 });
    if (state.answerNothing) return null;
    const entry = entries.get(Number(id));
    return entry ? JSON.parse(JSON.stringify(entry)) : null;
  };
  return state;
}

function storedState(db) {
  const entries = db.tables[ENTRIES].map(e => `${e.entry_id}:${e.entry_date}:${e.posting_status ?? 'null'}`).sort();
  const lines = db.tables[LINES].map(l => `${l.entry_id}#${l.line_index}:${l.side}:${l.value}:${l.account_id}`).sort();
  return { entries, lines };
}

function expectedState(erp) {
  const db = { tables: { [ENTRIES]: [], [LINES]: [] } };
  for (const entry of erp.entries.values()) { db.tables[ENTRIES].push(normalizeEntry(entry)); db.tables[LINES].push(...normalizeLines(entry)); }
  return storedState(db);
}

const balanced = (id, amount = 100) => erpEntry(id, [['debit', amount, 1], ['credite', amount, 2]]);
const FULL = { fromId: 0, missStreak: Infinity, maxEntries: Infinity };

async function seeded(erp, options) {
  const db = fakeDb(options);
  await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  return db;
}

test('a full walk stores every entry with its lines', async () => {
  const erp = stubErp([balanced(1), balanced(2), erpEntry(5, [['debit', 30, 1], ['debit', 20, 3], ['credite', 50, 2]])]);
  const db = await seeded(erp);
  assert.deepEqual(storedState(db), expectedState(erp));
  assert.equal(db.tables[LINES].length, 7);
  assert.equal(db.stats.tableWrites, 0, 'with the database function present nothing is written table by table');
});

test('an entry edited in SmartERP is replaced, amounts, accounts and date included', async () => {
  const erp = stubErp([balanced(1), balanced(2, 250), balanced(3)]);
  const db = await seeded(erp);
  erp.entries.set(2, erpEntry(2, [['debit', 975.5, 7], ['credite', 975.5, 2]], { date: '2026-04-15', year: '2026' }));
  const result = await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  assert.deepEqual(storedState(db), expectedState(erp));
  const stored = db.tables[ENTRIES].find(e => e.entry_id === '2');
  assert.equal(stored.entry_date, '2026-04-15');
  assert.deepEqual(db.tables[LINES].filter(l => l.entry_id === '2').map(l => [l.side, l.value, l.account_id]), [['debit', 975.5, '7'], ['credit', 975.5, '2']]);
  assert.equal(result.removed, 0);
});

test('an entry that now has fewer lines keeps none of its old lines', async () => {
  const erp = stubErp([balanced(1), erpEntry(2, [['debit', 60, 1], ['debit', 40, 3], ['credite', 100, 2], ['debit', 2033, 9]])]);
  const db = await seeded(erp);
  assert.equal(db.tables[LINES].filter(l => l.entry_id === '2').length, 4);
  erp.entries.set(2, erpEntry(2, [['debit', 100, 1], ['credite', 100, 2]]));
  await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  const lines = db.tables[LINES].filter(l => l.entry_id === '2');
  assert.deepEqual(lines.map(l => l.line_index), [0, 1], 'line_index 2 and 3 from the longer version must be gone');
  const debit = lines.filter(l => l.side === 'debit').reduce((s, l) => s + l.value, 0);
  const credit = lines.filter(l => l.side === 'credit').reduce((s, l) => s + l.value, 0);
  assert.equal(debit, credit, 'the stored entry balances again');
  assert.deepEqual(storedState(db), expectedState(erp));
});

test('without the database function the same end state is reached table by table', async () => {
  const erp = stubErp([balanced(1), erpEntry(2, [['debit', 60, 1], ['debit', 40, 3], ['credite', 100, 2]]), balanced(3)]);
  const db = await seeded(erp, { withRpc: false });
  erp.entries.set(2, erpEntry(2, [['debit', 100, 1], ['credite', 100, 2]]));
  erp.entries.delete(3);
  const result = await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  assert.deepEqual(storedState(db), expectedState(erp));
  assert.equal(result.removed, 1);
  assert.equal(db.stats.rpcCalls, 0);
  assert.equal(db.stats.rpcMissing, 1, 'the missing function is probed once per client, not once per batch');
  assert.ok(db.tables[ENTRIES].every(e => !('posting_status' in e)), 'posting_status is not written to a database that does not have the column');
});

test('an entry deleted in SmartERP is removed together with its lines', async () => {
  const erp = stubErp([balanced(1), balanced(2), balanced(3), balanced(30)]);
  const db = await seeded(erp);
  erp.entries.delete(2);
  const result = await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  assert.equal(result.removed, 1);
  assert.deepEqual(result.removedIds, ['2']);
  assert.equal(result.removalsSkipped, 0);
  assert.equal(db.tables[ENTRIES].some(e => e.entry_id === '2'), false);
  assert.equal(db.tables[LINES].some(l => l.entry_id === '2'), false, 'no orphan lines');
  assert.deepEqual(storedState(db), expectedState(erp));
  /* The removal was not taken on one look: id 2 was read twice, and an
     entry known to exist was read again after it. */
  assert.equal(erp.reads.filter(id => id === 2).length >= 3, true);
});

test('a walk that fails part-way removes nothing', async () => {
  const erp = stubErp([balanced(1), balanced(2), balanced(3), balanced(25), balanced(26)]);
  const db = await seeded(erp);
  erp.entries.delete(2);       /* first window: genuinely gone */
  erp.entries.delete(26);      /* second window: gone, but that window fails */
  erp.failIds.add(27);
  await assert.rejects(() => syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader }), /HTTP 502/);
  assert.equal(db.tables[ENTRIES].some(e => e.entry_id === '2'), true, 'a deletion seen before the failure is NOT applied by a failed walk');
  assert.equal(db.tables[ENTRIES].some(e => e.entry_id === '26'), true);
  assert.equal(db.tables[LINES].filter(l => l.entry_id === '2' || l.entry_id === '26').length, 4);
  /* Retry once SmartERP answers again: now the walk completes and both go. */
  erp.failIds.clear();
  const retry = await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  assert.equal(retry.removed, 2);
  assert.deepEqual(storedState(db), expectedState(erp));
});

test('a range that was not walked is never touched', async () => {
  const erp = stubErp([balanced(1), balanced(2), balanced(45)]);
  const db = await seeded(erp);
  erp.entries.delete(45);
  erp.entries.delete(2);
  erp.reads.length = 0;
  const result = await syncJournalEntries(db, { ...FULL, maxId: 20, reader: erp.reader });
  assert.equal(result.removed, 1, 'only the deletion inside ids 1..20');
  assert.equal(db.tables[ENTRIES].some(e => e.entry_id === '45'), true, 'id 45 is outside the walked range');
  assert.equal(erp.reads.includes(45), false);
});

test('when SmartERP answers every id with nothing, no stored entry is removed', async () => {
  const erp = stubErp([balanced(1), balanced(2), balanced(3), balanced(30)]);
  const db = await seeded(erp);
  const before = storedState(db);
  erp.answerNothing = true;    /* an expired session or closed account can look exactly like this */
  const part = await syncJournalEntries(db, { ...FULL, maxId: 20, reader: erp.reader });
  assert.equal(part.removed, 0);
  assert.equal(part.removalsSkipped, 3);
  assert.equal(part.removalSkipReason, 'source_not_answering', 'the stored entry outside the range no longer reads back either');
  const whole = await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  assert.equal(whole.removed, 0);
  assert.equal(whole.removalsSkipped, 4);
  assert.equal(whole.removalSkipReason, 'no_reference_entry', 'nothing is left to prove SmartERP is answering');
  assert.deepEqual(storedState(db), before);
  /* The ordinary run (head re-check + rolling refresh) is protected the same way. */
  const ordinary = await syncJournalEntries(db, { reader: erp.reader });
  assert.equal(ordinary.removed, 0);
  assert.deepEqual(storedState(db), before);
});

test('more disappearances than the limit are reported, not applied', async () => {
  const erp = stubErp(Array.from({ length: 10 }, (_, i) => balanced(i + 1)));
  const db = await seeded(erp);
  for (const id of [2, 3, 4, 5]) erp.entries.delete(id);
  const result = await syncJournalEntries(db, { ...FULL, maxId: 60, maxRemovals: 3, reader: erp.reader });
  assert.equal(result.removed, 0);
  assert.equal(result.removalsSkipped, 4);
  assert.equal(result.removalSkipReason, 'over_limit');
  assert.equal(db.tables[ENTRIES].length, 10);
  const allowed = await syncJournalEntries(db, { ...FULL, maxId: 60, maxRemovals: 4, reader: erp.reader });
  assert.equal(allowed.removed, 4);
  assert.deepEqual(storedState(db), expectedState(erp));
});

test('an id that answers again on the second look is written, not removed', async () => {
  const erp = stubErp([balanced(1), balanced(2), balanced(3)]);
  const db = await seeded(erp);
  let hidden = true;
  const flaky = async (sb, id) => {
    if (Number(id) === 2 && hidden) { hidden = false; return null; }
    return erp.reader(sb, id);
  };
  const result = await syncJournalEntries(db, { ...FULL, maxId: 60, reader: flaky });
  assert.equal(result.removed, 0);
  assert.equal(result.removalsSkipped, 0);
  assert.deepEqual(storedState(db), expectedState(erp));
});

test('a draft is stored flagged as unposted and a posted entry as posted', async () => {
  const erp = stubErp([
    erpEntry(1, [['debit', 10, 1], ['credite', 10, 2]], { status: 'posted', posted: true }),
    erpEntry(2, [['debit', 70, 1], ['credite', 70, 2]], { status: 'unposted', posted: false }),
  ]);
  const db = await seeded(erp);
  assert.equal(db.tables[ENTRIES].find(e => e.entry_id === '1').posting_status, 'posted');
  assert.equal(db.tables[ENTRIES].find(e => e.entry_id === '2').posting_status, 'unposted');
});

test('posting status is only what the source states; a read that states nothing keeps the stored one', async () => {
  assert.equal(postingStatusOf({ status: 'Unposted' }), 'unposted');
  assert.equal(postingStatusOf({ posted: false }), 'unposted');
  assert.equal(postingStatusOf({ posted: 1 }), 'posted');
  /* The verified get_entry payload: no status, and confirm_by is filled on
     drafts as well, so it must not be read as "posted". */
  assert.equal(postingStatusOf(REAL_ENTRY), null);
  assert.equal(normalizeEntry(REAL_ENTRY).posting_status, null);

  const erp = stubErp([erpEntry(2, [['debit', 70, 1], ['credite', 70, 2]], { status: 'unposted' })]);
  const db = await seeded(erp);
  erp.entries.set(2, erpEntry(2, [['debit', 70, 1], ['credite', 70, 2]]));   /* same entry, read without a status */
  await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  assert.equal(db.tables[ENTRIES].find(e => e.entry_id === '2').posting_status, 'unposted');
});

test('re-running a walk changes nothing, and a retry after a failed write completes it', async () => {
  const erp = stubErp([balanced(1), erpEntry(2, [['debit', 60, 1], ['debit', 40, 3], ['credite', 100, 2]]), balanced(25)]);
  const db = fakeDb();
  db.stats.failNextRpc = { code: '57014', message: 'canceling statement due to statement timeout' };
  await assert.rejects(() => syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader }), error => /statement timeout/.test(error.message));
  assert.deepEqual(storedState(db), { entries: [], lines: [] }, 'a failed batch leaves nothing half-written');
  await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  const once = storedState(db);
  assert.deepEqual(once, expectedState(erp));
  const again = await syncJournalEntries(db, { ...FULL, maxId: 60, reader: erp.reader });
  assert.deepEqual(storedState(db), once);
  assert.equal(db.tables[ENTRIES].length, 3);
  assert.equal(db.tables[LINES].length, 7, 'no duplicated lines');
  assert.equal(again.removed, 0);
});

test('an answer for a different entry than the one requested stops the walk and is never stored', async () => {
  const erp = stubErp([balanced(1), balanced(2)]);
  const wrong = async (sb, id) => (Number(id) === 2 ? erp.reader(sb, 1) : erp.reader(sb, id));
  const db = fakeDb();
  await assert.rejects(() => syncJournalEntries(db, { ...FULL, maxId: 20, reader: wrong }), /returned journal entry 1 for a request for entry 2/);
  assert.equal(db.tables[ENTRIES].length, 0);
});

test('the default run adds new entries and re-reads the entries that have waited longest', async () => {
  const erp = stubErp(Array.from({ length: 200 }, (_, i) => balanced(i + 1)));
  const db = fakeDb();
  await syncJournalEntries(db, { fromId: 0, maxId: 200, missStreak: Infinity, maxEntries: Infinity, reader: erp.reader });
  /* Age the stored rows: id 1 waited longest. */
  db.tables[ENTRIES].forEach(entry => { entry.last_synced_at = new Date(Date.UTC(2026, 0, 1, 0, 0, Number(entry.entry_id))).toISOString(); });
  erp.entries.set(7, erpEntry(7, [['debit', 555, 4], ['credite', 555, 2]]));   /* edited long after the re-check window passed it */
  erp.entries.delete(12);                                                    /* deleted, also far below the head */
  erp.entries.set(201, balanced(201));                                       /* new */
  erp.reads.length = 0;
  const result = await syncJournalEntries(db, { refreshOldest: 50, reader: erp.reader });
  assert.equal(result.startedFrom, 161, 'head re-checks the newest 40 stored ids');
  assert.deepEqual([result.refreshed.from, result.refreshed.to], [1, 50]);
  assert.equal(db.tables[LINES].find(l => l.entry_id === '7' && l.side === 'debit').value, 555);
  assert.equal(db.tables[ENTRIES].some(e => e.entry_id === '12'), false);
  assert.equal(db.tables[ENTRIES].some(e => e.entry_id === '201'), true);
  assert.equal(result.removed, 1);
  assert.equal(erp.reads.includes(100), false, 'ids outside the head and the refresh slice are not read in this run');
  /* The next run moves on to the next slice instead of repeating this one. */
  const next = await syncJournalEntries(db, { refreshOldest: 50, reader: erp.reader });
  assert.equal(next.refreshed.from, 51);
  const off = await syncJournalEntries(db, { refreshOldest: 0, reader: erp.reader });
  assert.equal(off.refreshed, null);
});

test('upsertEntries keeps its signature and no longer leaves stale lines', async () => {
  const db = fakeDb();
  assert.equal(await upsertEntries(db, [erpEntry(9, [['debit', 5, 1], ['debit', 5, 3], ['credite', 10, 2]])]), 1);
  assert.equal(await upsertEntries(db, [erpEntry(9, [['debit', 10, 1], ['credite', 10, 2]])]), 1);
  assert.equal(db.tables[LINES].length, 2);
  assert.equal(await upsertEntries(db, []), 0);
});

/* ── The real per-id read, against a stubbed SmartERP HTTP API ─────────── */
const SMART_KEYS = ['SMARTLIFE_API_BASE_URL', 'SMARTLIFE_COMPANY', 'SMARTLIFE_USERNAME', 'SMARTLIFE_PASSWORD'];
const configDb = { from: () => ({ select: () => ({ eq: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }) }) };

function stubSmartErpHttp(respond) {
  process.env.SMARTLIFE_API_BASE_URL = 'https://smarterp.example/api/v3';
  process.env.SMARTLIFE_COMPANY = 'alfarooqe';
  process.env.SMARTLIFE_USERNAME = 'owner';
  process.env.SMARTLIFE_PASSWORD = 'password';
  const requests = [];
  global.fetch = async (url, options) => {
    const parsed = new URL(String(url));
    requests.push({ path: parsed.pathname, method: options?.method });
    if (parsed.pathname.endsWith('/user/login')) return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, logged_in: true, access_token: 'tok' }) };
    return respond(parsed.pathname);
  };
  return requests;
}

test.afterEach(() => {
  clearSmartErpTokenForTests();
  delete global.fetch;
  SMART_KEYS.forEach(key => delete process.env[key]);
});

test('readJournalEntry: an entry, a genuine gap, a failure and a wrong id are four different answers', async () => {
  const requests = stubSmartErpHttp(path => {
    const id = path.split('/').pop();
    if (id === '10202') return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: REAL_ENTRY }) };
    if (id === '77') return { ok: true, status: 200, text: async () => '' };
    if (id === '78') return { ok: true, status: 200, text: async () => '<br />not json' };
    if (id === '79') return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, data: { ...REAL_ENTRY, id: '80' } }) };
    return { ok: false, status: 500, text: async () => JSON.stringify({ message: 'server error' }) };
  });
  assert.equal((await readJournalEntry(configDb, 10202)).id, '10202');
  assert.equal(await readJournalEntry(configDb, 77), null);
  assert.equal(await readJournalEntry(configDb, 78), null);
  await assert.rejects(() => readJournalEntry(configDb, 79), /returned journal entry 80 for a request for entry 79/);
  await assert.rejects(() => readJournalEntry(configDb, 500), /server error/);
  assert.ok(requests.every(r => r.method === 'GET' || r.path.endsWith('/user/login')), 'read-only: nothing but GET after the login');
});

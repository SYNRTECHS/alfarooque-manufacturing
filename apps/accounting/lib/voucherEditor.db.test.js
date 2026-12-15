'use strict';

/* The payload of the full-page voucher editor (lib/voucherEditorPayload.js), sent through the real server path
   (lib/vouchersStore.js) into a disposable in-process Postgres (PGlite) carrying v05-v25 (lib/vouchersTestkit.js).
   Save, read with blockers, list, post with the switch on in this test database, print, the old reversal path refused
   with a pointer to the voucher, and the voucher's own reversal. Ledger facts are asserted, not only answers. Nothing
   touches Supabase; every figure is made up. */

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('./vouchersStore');
const { editorPayload, emptyAccountLine } = require('./voucherEditorPayload');
const { reversePayment } = require('./nativeDocuments');
const { PGlite, ACTOR, n, money, vouchersDb, sourceDoc, account, postedInvoice, ledger, assertBooksBalance } = require('./vouchersTestkit');

const skip = !PGlite;
/* 3 x 100.00 + 15% VAT = 345.00 */
const LINE345 = [{ description: 'Panel', qty: 3, unit_price: 100, tax_rate: 15 }];

/* Stand-in for the Supabase client over PGlite: rpc() calls the function with named arguments, from() runs the few
   PostgREST filters the store uses as plain SQL. Errors come back as { error } with the database message, as
   supabase-js gives them. */
function client(db) {
  const ident = name => `"${String(name).trim().replace(/"/g, '')}"`;
  function from(table) {
    const state = { columns: '*', count: false, where: [], params: [], order: [], limit: null, offset: null };
    const add = (sql, value) => { state.params.push(value); state.where.push(sql.replace('?', `$${state.params.length}`)); return q; };
    const q = {
      select(columns = '*', options) { state.columns = columns; state.count = !!(options && options.count); return q; },
      eq: (c, v) => add(`${ident(c)} = ?`, v),
      neq: (c, v) => add(`${ident(c)} <> ?`, v),
      gte: (c, v) => add(`${ident(c)} >= ?`, v),
      lte: (c, v) => add(`${ident(c)} <= ?`, v),
      ilike: (c, v) => add(`${ident(c)} ilike ?`, v),
      is: (c, v) => { state.where.push(`${ident(c)} is ${v === null ? 'null' : v ? 'true' : 'false'}`); return q; },
      in: (c, list) => {
        if (!list.length) { state.where.push('false'); return q; }
        const marks = list.map(v => { state.params.push(v); return `$${state.params.length}`; });
        state.where.push(`${ident(c)}::text in (${marks.map(m => `${m}::text`).join(', ')})`);
        return q;
      },
      order: (c, options) => { state.order.push(`${ident(c)} ${options && options.ascending === false ? 'desc' : 'asc'}`); return q; },
      range: (a, b) => { state.offset = a; state.limit = b - a + 1; return q; },
      limit: count => { state.limit = count; return q; },
      async run() {
        const cols = state.columns.trim() === '*' ? '*' : state.columns.split(',').map(ident).join(', ');
        const where = state.where.length ? ` where ${state.where.join(' and ')}` : '';
        const sql = `select ${cols} from ${ident(table)}${where}${state.order.length ? ` order by ${state.order.join(', ')}` : ''}`
          + `${state.limit !== null ? ` limit ${state.limit}` : ''}${state.offset !== null ? ` offset ${state.offset}` : ''}`;
        try {
          const rows = (await db.query(sql, state.params)).rows;
          const count = state.count ? Number((await db.query(`select count(*)::int c from ${ident(table)}${where}`, state.params)).rows[0].c) : null;
          return { data: rows, error: null, count };
        } catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
      },
      async maybeSingle() { const r = await q.run(); return { ...r, data: r.data ? r.data[0] || null : null }; },
      then(resolve, reject) { return q.run().then(resolve, reject); },
    };
    return q;
  }
  return {
    from,
    rpc: async (fn, args = {}) => {
      const keys = Object.keys(args);
      const values = keys.map(k => args[k]);
      const sql = `select ${fn}(${keys.map((k, i) => `${k} => $${i + 1}${values[i] !== null && typeof values[i] === 'object' ? '::jsonb' : ''}`).join(', ')}) as r`;
      try {
        const rows = (await db.query(sql, values.map(v => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v)))).rows;
        return { data: rows[0].r, error: null };
      } catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
    },
  };
}

const keyOf = d => d.invoice_id || d.bill_id || `${d.source_record_type}:${d.source_external_id}`;

test('receipt from the full page: save, replay, read with no blockers, list, post, print; the old reversal path points to the voucher; reverse', { skip }, async () => {
  const db = await vouchersDb();
  /* The kit's platform_users has id and email; the print names the user by full_name when there is one. */
  await db.exec('alter table platform_users add column if not exists full_name text');
  await db.query("update platform_users set full_name = 'Test Accountant' where id = $1", [ACTOR]);
  const sb = client(db);
  const inv = await postedInvoice(db, 'Acme Trading', LINE345);
  await sourceDoc(db, 'sale', '501', { party: 'Acme Trading', date: '2026-10-05', total: 400, balance: 400 });

  /* What the page shows when the customer is chosen, and what the user picks: 300 of the 345 invoice, all of the 400. */
  const open = await store.openDocuments(sb, 'receipt', 'Acme Trading');
  const docs = Object.fromEntries(open.documents.map(d => [d.number || d.source_external_id, d]));
  const native = open.documents.find(d => d.invoice_id === inv.invoice.id);
  const imported = open.documents.find(d => d.source_external_id === '501');
  assert.ok(native && imported, `both documents are offered: ${Object.keys(docs)}`);
  assert.deepEqual([money(native.balance), money(imported.balance)], ['345.00', '400.00']);

  const form = { counterpart: 'party', voucher_date: '2026-12-05', amount: '1000', money_account_id: db.money.bank, party_name: 'Acme Trading', reference: 'TRX-1', notes: '' };
  const payload = editorPayload(form, { allocations: [{ doc: native, amount: '300' }, { doc: imported, amount: '400.00' }, { doc: null, amount: '9' }] });
  const before = await ledger(db);
  const entries = await n(db, 'select count(*) n from acc_journal_entries');

  const saved = await store.saveDraft(sb, 'receipt', payload, ACTOR, { headerKey: 'page-key-1' });
  assert.deepEqual([saved.voucher.status, saved.voucher.voucher_number, saved.voucher.kind, saved.voucher.party_type, money(saved.voucher.amount)], ['Draft', null, 'receipt', 'customer', '1000.00']);
  assert.deepEqual(saved.lines.map(l => [keyOf(l), money(l.amount)]), [[inv.invoice.id, '300.00'], ['sales_invoice:501', '400.00']]);
  const again = await store.saveDraft(sb, 'receipt', payload, ACTOR, { headerKey: 'page-key-1' });
  assert.deepEqual([again.voucher.id, again.replayed], [saved.voucher.id, true], 'a second click of Save returns the same draft');
  assert.equal(await n(db, 'select count(*) n from acc_vouchers'), 1);
  assert.deepEqual(await ledger(db), before, 'a draft moves nothing');

  const read = await store.getVoucher(sb, 'receipt', saved.voucher.id);
  assert.deepEqual(read.blockers, [], 'the switch is on in this database and nothing else blocks posting');
  assert.deepEqual(read.lines.map(l => l.document && l.document.number), [inv.invoice.invoice_number, 'REF-501'], 'the lines carry the document numbers');
  await assert.rejects(store.getVoucher(sb, 'payment', saved.voucher.id), e => e.code === 'NOT_FOUND' && e.status === 404, 'not through the other module');
  const list = await store.listVouchers(sb, 'receipt', new URLSearchParams('q=ACME&status=Draft'));
  assert.deepEqual([list.total, list.vouchers[0].id, money(list.vouchers[0].allocated), money(list.vouchers[0].unallocated)], [1, saved.voucher.id, '700.00', '300.00']);
  assert.equal((await store.listVouchers(sb, 'payment', new URLSearchParams(''))).total, 0);
  const caps = await store.capabilities(sb);
  assert.deepEqual([caps.postingEnabled, caps.controlAccounts.receivables], [true, true]);

  /* Post with the version the page read. */
  const posted = await store.postVoucher(sb, 'receipt', saved.voucher.id, read.voucher.version, ACTOR);
  assert.equal(posted.voucher.status, 'Posted');
  assert.match(posted.voucher.voucher_number, /^RCPT-/);
  const after = await ledger(db);
  assert.equal(money(Number(after.bank || 0) - Number(before.bank || 0)), '1000.00', 'Dr bank 1000');
  assert.equal(money(Number(after.receivables || 0) - Number(before.receivables || 0)), '-1000.00', 'Cr receivables 1000 (700 settled + 300 advance)');
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), entries + 1);
  assert.equal(money(posted.unallocated), '300.00');
  assert.equal((await db.query('select status from acc_invoices where id = $1', [inv.invoice.id])).rows[0].status, 'Partially Paid');
  const replay = await store.postVoucher(sb, 'receipt', saved.voucher.id, read.voucher.version, ACTOR);
  assert.equal(replay.voucher.voucher_number, posted.voucher.voucher_number, 'a second Post returns the same voucher');
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), entries + 1);

  /* The print reads the posted rows. */
  const sheet = await store.printData(sb, 'receipt', saved.voucher.id);
  assert.deepEqual([sheet.number, sheet.type, sheet.method, sheet.unallocated, sheet.allocations.length, sheet.recorded_by.name], [posted.voucher.voucher_number, 'receipt', 'bank', '300.00', 2, 'Test Accountant']);
  assert.deepEqual(sheet.allocations.map(a => a.allocated).sort(), ['300.00', '400.00']);
  assert.ok(sheet.amount_in_words && sheet.amount_in_words.en);

  /* The invoice's own Reverse button must not reverse the voucher's payment row: 409 with the voucher, not
     CREDIT_ALREADY_USED, and nothing is written. */
  const paymentId = posted.voucher.payment_id;
  await assert.rejects(reversePayment(sb, paymentId, 'from the invoice screen', ACTOR), e => {
    assert.deepEqual([e.status, e.code, e.voucher.id, e.voucher.kind, e.voucher.href], [409, 'USE_VOUCHER_REVERSAL', saved.voucher.id, 'receipt', `/receipts/${saved.voucher.id}`]);
    assert.ok(e.message.includes(posted.voucher.voucher_number));
    return true;
  });
  assert.equal(await n(db, 'select count(*) n from acc_journal_entries'), entries + 1, 'no entry left behind');
  assert.equal((await db.query('select reversed_at from acc_payments where id = $1', [paymentId])).rows[0].reversed_at, null);

  /* Reverse through the voucher: everything back where it was. */
  await assert.rejects(store.reverseVoucher(sb, 'receipt', saved.voucher.id, { reason: 'typo', expected_version: posted.voucher.version - 1, date: '2026-12-10' }, ACTOR),
    e => e.code === 'STALE_VERSION' && e.status === 409);
  const reversed = await store.reverseVoucher(sb, 'receipt', saved.voucher.id, { reason: 'entered twice', expected_version: posted.voucher.version, date: '2026-12-10' }, ACTOR);
  assert.equal(reversed.voucher.status, 'Reversed');
  assert.deepEqual(await ledger(db), before, 'every account balance is back to its value before posting');
  assert.equal((await db.query('select status from acc_invoices where id = $1', [inv.invoice.id])).rows[0].status, 'Posted');
  assert.equal((await store.printData(sb, 'receipt', saved.voucher.id)).reversed, true);
  await assertBooksBalance(db, 'after the page receipt');
});

test('payment against accounts from the full page: the amount is the total of the lines; posting off answers 403 and draws no number', { skip }, async () => {
  const db = await vouchersDb({ enabled: false });
  const sb = client(db);
  const rent = await account(db, 'rent');
  const fuel = await account(db, 'fuel');
  const options = await store.accountOptions(sb, 'payment');
  assert.ok(options.accounts.some(a => a.id === rent), 'an expense account can be a line');
  assert.equal(options.accounts.some(a => a.name === 'receivables' || a.name === 'bank' || a.name === 'petty' || a.name === 'heading' || a.name === 'untyped'), false,
    'control, cash/bank, heading and untyped accounts are not offered');
  assert.deepEqual(options.money_accounts.map(m => m.kind).sort(), ['bank', 'cash', 'cash']);

  const lines = [{ ...emptyAccountLine(), account_id: rent, description: 'December rent', amount: '30.10' }, { account_id: fuel, description: '', amount: '9.90' }, emptyAccountLine()];
  const payload = editorPayload({ counterpart: 'account', voucher_date: '2026-12-06', money_account_id: db.money.cash, party_name: 'Landlord' }, { accountLines: lines });
  assert.equal(payload.amount, '40.00');
  const saved = await store.saveDraft(sb, 'payment', payload, ACTOR, { headerKey: 'page-key-2' });
  assert.deepEqual([saved.voucher.counterpart, money(saved.voucher.amount), saved.voucher.party_type], ['account', '40.00', null]);
  assert.deepEqual(saved.lines.map(l => [money(l.debit), money(l.credit)]), [['30.10', '0.00'], ['9.90', '0.00']]);

  const read = await store.getVoucher(sb, 'payment', saved.voucher.id);
  assert.deepEqual(read.blockers, ['VOUCHER_POSTING_DISABLED'], 'the page lists why it cannot be posted');
  const sequences = await n(db, 'select coalesce(sum(last_no), 0) n from acc_document_sequences');
  await assert.rejects(store.postVoucher(sb, 'payment', saved.voucher.id, read.voucher.version, ACTOR), e => {
    assert.deepEqual([e.status, e.code], [403, 'VOUCHER_POSTING_DISABLED']);
    assert.match(e.extra.error_ar, /[؀-ۿ]/);
    return true;
  });
  assert.equal(await n(db, 'select coalesce(sum(last_no), 0) n from acc_document_sequences'), sequences, 'no number was drawn');

  /* Switched on, the same draft posts: Dr rent 30.10, Dr fuel 9.90, Cr cash 40.00. */
  await db.query('update acc_settings set native_voucher_posting_enabled = true');
  const before = await ledger(db);
  const posted = await store.postVoucher(sb, 'payment', saved.voucher.id, read.voucher.version, ACTOR);
  assert.match(posted.voucher.voucher_number, /^PAY-/);
  const after = await ledger(db);
  const moved = name => money(Number(after[name] || 0) - Number(before[name] || 0));
  assert.deepEqual([moved('rent'), moved('fuel'), moved('cash')], ['30.10', '9.90', '-40.00']);
  const sheet = await store.printData(sb, 'payment', saved.voucher.id);
  assert.deepEqual([sheet.type, sheet.unallocated, sheet.account_lines.map(l => l.amount)], ['payment', null, ['30.10', '9.90']]);
  /* A draft is deleted; a posted voucher is not. */
  await assert.rejects(store.deleteDraft(sb, 'payment', saved.voucher.id, ACTOR), e => e.code === 'NOT_DRAFT' && e.status === 409);
  await assertBooksBalance(db, 'after the page payment');
});

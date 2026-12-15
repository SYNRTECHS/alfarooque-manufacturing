'use strict';

/* The voucher kinds added after receipts and payments (design steps 4-6), each sent from the page payload through the
   real server path (lib/vouchersStore.js) into a disposable in-process Postgres (PGlite) carrying v05-v25
   (lib/vouchersTestkit.js). Ledger facts are asserted, not only answers. Nothing touches Supabase; every figure is made
   up and worked out beside the case. */

const test = require('node:test');
const assert = require('node:assert/strict');
const store = require('./vouchersStore');
const helper = require('./voucherEditorPayload');
const { client } = require('./voucherPgClientTestkit');
const { PGlite, ACTOR, TAX_15, n, money, vouchersDb, account, ledger, assertBooksBalance } = require('./vouchersTestkit');

const skip = !PGlite;
const moved = (before, after, name) => money(Number(after[name] || 0) - Number(before[name] || 0));

/* ── Step 4: expenses ──────────────────────────────────────────────────────────────────────────────────────────── */

test('expense from the page: VAT computed by the database equals the page preview; VAT without supplier details is held; posts net + VAT; reverses', { skip }, async () => {
  const db = await vouchersDb();
  const sb = client(db);
  const rent = await account(db, 'rent');
  const fuel = await account(db, 'fuel');
  const options = await store.accountOptions(sb, 'expense');
  assert.ok(options.accounts.some(a => a.id === rent), 'an expense account is offered');
  assert.equal(options.accounts.some(a => ['capital', 'other_income', 'accrued', 'receivables', 'input_vat', 'cash', 'bank', 'petty'].includes(a.name)), false,
    'equity, revenue, liability, control and cash/bank accounts are not offered for an expense');
  assert.ok(options.tax_codes.some(t => t.id === TAX_15));

  /* 100.50 at 15% = 15.075 -> 15.08; 20.00 without VAT. Net 120.50, VAT 15.08, paid 135.58. */
  const lines = [{ account_id: rent, description: 'Office rent', amount: '100.50', tax_code_id: TAX_15 }, { account_id: fuel, description: 'Fuel', amount: '20', tax_code_id: '' }, helper.emptyExpenseLine()];
  const preview = helper.expenseTotals(lines, options.tax_codes);
  assert.deepEqual(preview, { net: 12050, tax: 1508, total: 13558 });
  const form = { voucher_date: '2026-12-06', money_account_id: db.money.cash, party_name: 'Landlord Co', party_vat_number: '', supplier_invoice_number: '', reference: '', notes: '' };
  const saved = await store.saveDraft(sb, 'expense', helper.expensePayload(form, lines), ACTOR, { headerKey: 'exp-key-1' });
  assert.deepEqual([saved.voucher.kind, saved.voucher.counterpart, saved.voucher.party_type, money(saved.voucher.amount)], ['expense', null, 'supplier', '135.58'], 'the database total equals the preview');
  assert.deepEqual(saved.lines.map(l => [money(l.debit), money(l.tax_amount)]), [['100.50', '15.08'], ['20.00', '0.00']]);

  const held = await store.getVoucher(sb, 'expense', saved.voucher.id);
  assert.deepEqual(held.blockers, ['EXPENSE_VAT_NEEDS_SUPPLIER'], 'input VAT needs the supplier VAT number and invoice number');
  await assert.rejects(store.postVoucher(sb, 'expense', saved.voucher.id, held.voucher.version, ACTOR), e => e.code === 'EXPENSE_VAT_NEEDS_SUPPLIER' && e.status === 400);

  const complete = await store.saveDraft(sb, 'expense', { ...helper.expensePayload({ ...form, party_vat_number: '300000000000003', supplier_invoice_number: 'LL-9' }, lines), expected_version: held.voucher.version }, ACTOR, { id: saved.voucher.id });
  const read = await store.getVoucher(sb, 'expense', saved.voucher.id);
  assert.deepEqual(read.blockers, []);
  await assert.rejects(store.getVoucher(sb, 'payment', saved.voucher.id), e => e.code === 'NOT_FOUND', 'not through another module');
  const before = await ledger(db);
  const posted = await store.postVoucher(sb, 'expense', saved.voucher.id, complete.voucher.version, ACTOR);
  assert.match(posted.voucher.voucher_number, /^EXP-/);
  const after = await ledger(db);
  assert.deepEqual([moved(before, after, 'rent'), moved(before, after, 'fuel'), moved(before, after, 'input_vat'), moved(before, after, 'cash')], ['100.50', '20.00', '15.08', '-135.58']);
  const vat = (await db.query("select acc_report_voucher_vat('2026-12-01'::date, '2026-12-31'::date) r")).rows[0].r;
  assert.deepEqual([money(vat.documents.input_vat), money(vat.ledger.input_account_movement)], ['15.08', '15.08'], 'the VAT report of v25 agrees with the ledger');

  const sheet = await store.printData(sb, 'expense', saved.voucher.id);
  assert.deepEqual(sheet.account_lines.map(l => l.amount), ['100.50', '20.00', '15.08']);
  assert.deepEqual([sheet.title.en, sheet.supplier_invoice_number, sheet.amount], ['Expense Voucher', 'LL-9', '135.58']);
  const list = await store.listVouchers(sb, 'expense', new URLSearchParams('q=landlord'));
  assert.equal(list.total, 1);

  const reversed = await store.reverseVoucher(sb, 'expense', saved.voucher.id, { reason: 'wrong month', expected_version: posted.voucher.version, date: '2026-12-10' }, ACTOR);
  assert.equal(reversed.voucher.status, 'Reversed');
  assert.deepEqual(await ledger(db), before, 'the reversal puts every account back');
  await assertBooksBalance(db, 'after the expense');
});

test('expense: a draft is refused without lines, without an account, and with a credit line, before anything is written', { skip }, async () => {
  const db = await vouchersDb({ enabled: false });
  const sb = client(db);
  const rent = await account(db, 'rent');
  const count = () => n(db, 'select count(*) n from acc_vouchers');
  await assert.rejects(store.saveDraft(sb, 'expense', { lines: [] }, ACTOR, { headerKey: 'e1' }), e => e.code === 'NO_LINES');
  await assert.rejects(store.saveDraft(sb, 'expense', { lines: [{ amount: '5' }] }, ACTOR, { headerKey: 'e2' }), e => e.code === 'INVALID_VOUCHER_LINE');
  await assert.rejects(store.saveDraft(sb, 'expense', { lines: [{ account_id: rent, credit: '5' }] }, ACTOR, { headerKey: 'e3' }), e => e.code === 'INVALID_VOUCHER_LINE');
  await assert.rejects(store.saveDraft(sb, 'expense', { lines: [{ account_id: rent, amount: '5' }] }, ACTOR, {}), e => e.code === 'IDEMPOTENCY_KEY_REQUIRED');
  assert.equal(await count(), 0);
  const ok = await store.saveDraft(sb, 'expense', { lines: [{ account_id: rent, amount: '5' }] }, ACTOR, { headerKey: 'e4' });
  assert.deepEqual((await store.getVoucher(sb, 'expense', ok.voucher.id)).blockers.slice(0, 2), ['VOUCHER_POSTING_DISABLED', 'MONEY_ACCOUNT_REQUIRED']);
  assert.equal(await count(), 1);
});

/* ── Step 5: transfers and balances ────────────────────────────────────────────────────────────────────────────── */

test('transfer from the page: only cash/bank accounts are offered; same account refused; posts Dr to / Cr from; balances move; reverses', { skip }, async () => {
  const db = await vouchersDb();
  const sb = client(db);
  const options = await store.accountOptions(sb, 'transfer');
  assert.deepEqual([options.accounts.length, options.money_accounts.length], [0, 3], 'no account lines for a transfer; the three cash/bank accounts');
  /* The page refuses the same account twice, and so does the server for a caller that skips the page. */
  assert.throws(() => helper.transferPayload({ amount: '60', money_account_id: db.money.bank, to_money_account_id: db.money.bank }), e => e.code === 'TRANSFER_ACCOUNTS_INVALID');
  await assert.rejects(store.saveDraft(sb, 'transfer', { amount: '60', money_account_id: db.money.bank, to_money_account_id: db.money.bank }, ACTOR, { headerKey: 't0' }),
    e => e.code === 'TRANSFER_ACCOUNTS_INVALID');
  const saved = await store.saveDraft(sb, 'transfer', helper.transferPayload({ voucher_date: '2026-12-07', amount: '60.25', money_account_id: db.money.bank, to_money_account_id: db.money.petty, reference: 'DEP-1' }),
    ACTOR, { headerKey: 't1' });
  assert.deepEqual([saved.voucher.kind, money(saved.voucher.amount), saved.lines.length, saved.voucher.party_name], ['transfer', '60.25', 0, null]);
  const read = await store.getVoucher(sb, 'transfer', saved.voucher.id);
  assert.deepEqual(read.blockers, []);
  const balance = async () => Object.fromEntries((await store.balances(sb, '2026-12-31')).accounts.map(a => [a.name, money(a.balance)]));
  const before = await balance();
  const ledgerBefore = await ledger(db);
  const posted = await store.postVoucher(sb, 'transfer', saved.voucher.id, read.voucher.version, ACTOR);
  assert.match(posted.voucher.voucher_number, /^TRF-/);
  const after = await balance();
  assert.deepEqual([money(after['Main bank'] - before['Main bank']), money(after['Petty cash'] - before['Petty cash'])], ['-60.25', '60.25']);
  const ledgerAfter = await ledger(db);
  assert.deepEqual([moved(ledgerBefore, ledgerAfter, 'bank'), moved(ledgerBefore, ledgerAfter, 'petty')], ['-60.25', '60.25']);
  assert.equal(await n(db, 'select count(*) n from acc_payments where voucher_id = $1', [saved.voucher.id]), 0, 'a transfer writes no payment row');
  const sheet = await store.printData(sb, 'transfer', saved.voucher.id);
  assert.deepEqual([sheet.party, sheet.account_lines.map(l => l.name)], [null, ['From: Main bank', 'To: Petty cash']]);
  await store.reverseVoucher(sb, 'transfer', saved.voucher.id, { reason: 'wrong account', expected_version: posted.voucher.version, date: '2026-12-08' }, ACTOR);
  assert.deepEqual(await balance(), before, 'the reversal puts both balances back');
  await assertBooksBalance(db, 'after the transfer');
});

/* ── Step 6: manual journal entries ────────────────────────────────────────────────────────────────────────────── */

test('manual journal from the page: unbalanced is held; receivables refused always; input VAT only with Manage; balanced posts; reversal swaps', { skip }, async () => {
  const db = await vouchersDb();
  const sb = client(db);
  const [rent, accrued, receivables, inputVat] = [await account(db, 'rent'), await account(db, 'accrued'), await account(db, 'receivables'), await account(db, 'input_vat')];
  const options = await store.accountOptions(sb, 'journal');
  assert.equal(options.accounts.some(a => a.id === receivables), false, 'receivables is never offered');
  assert.equal(options.accounts.find(a => a.id === inputVat).control_key, 'input_vat', 'input VAT is offered, marked as a control account');
  assert.ok(options.accounts.some(a => a.name === 'bank'), 'a manual journal may post to a cash or bank account');

  /* Unbalanced draft: saved, held at posting. */
  const lines = [{ account_id: rent, description: 'December accrual', debit: '500', credit: '' }, { account_id: accrued, description: '', debit: '', credit: '450' }];
  assert.equal(helper.journalTotals(lines).balanced, false);
  const draft = await store.saveDraft(sb, 'journal', helper.journalPayload({ voucher_date: '2026-12-08', reference: 'YE-1' }, lines), ACTOR, { headerKey: 'j1' });
  assert.deepEqual((await store.getVoucher(sb, 'journal', draft.voucher.id)).blockers, ['UNBALANCED_JOURNAL']);

  /* Receivables by hand: refused even with Manage. */
  const ar = await store.saveDraft(sb, 'journal', helper.journalPayload({ voucher_date: '2026-12-08' }, [{ account_id: receivables, debit: '10' }, { account_id: rent, credit: '10' }]), ACTOR, { headerKey: 'j2' });
  assert.deepEqual((await store.getVoucher(sb, 'journal', ar.voucher.id, { allowControl: true })).blockers, ['CONTROL_ACCOUNT_BLOCKED:receivables']);
  await assert.rejects(store.postVoucher(sb, 'journal', ar.voucher.id, ar.voucher.version, ACTOR, true), e => e.code === 'CONTROL_ACCOUNT_BLOCKED' && e.extra.detail === 'receivables');

  /* Input VAT: refused without Manage, posts with it. */
  const vatLines = [{ account_id: inputVat, debit: '15' }, { account_id: accrued, credit: '15' }];
  const vat = await store.saveDraft(sb, 'journal', helper.journalPayload({ voucher_date: '2026-12-08' }, vatLines), ACTOR, { headerKey: 'j3' });
  assert.deepEqual((await store.getVoucher(sb, 'journal', vat.voucher.id)).blockers, ['CONTROL_ACCOUNT_BLOCKED:input_vat']);
  assert.deepEqual((await store.getVoucher(sb, 'journal', vat.voucher.id, { allowControl: true })).blockers, []);
  await assert.rejects(store.postVoucher(sb, 'journal', vat.voucher.id, vat.voucher.version, ACTOR, false), e => e.code === 'CONTROL_ACCOUNT_BLOCKED');
  const before = await ledger(db);
  const postedVat = await store.postVoucher(sb, 'journal', vat.voucher.id, vat.voucher.version, ACTOR, true);
  assert.match(postedVat.voucher.voucher_number, /^JV-/);
  assert.deepEqual([moved(before, await ledger(db), 'input_vat'), moved(before, await ledger(db), 'accrued')], ['15.00', '-15.00']);

  /* The unbalanced draft corrected and posted: Dr rent 450 / Cr accrued 450; then reversed. */
  const fixed = await store.saveDraft(sb, 'journal', { ...helper.journalPayload({ voucher_date: '2026-12-08', reference: 'YE-1' }, [{ ...lines[0], debit: '450' }, lines[1]]), expected_version: draft.voucher.version }, ACTOR, { id: draft.voucher.id });
  assert.deepEqual([money(fixed.voucher.amount), (await store.getVoucher(sb, 'journal', draft.voucher.id)).blockers], ['450.00', []]);
  const mid = await ledger(db);
  const posted = await store.postVoucher(sb, 'journal', draft.voucher.id, fixed.voucher.version, ACTOR);
  assert.deepEqual([moved(mid, await ledger(db), 'rent'), moved(mid, await ledger(db), 'accrued')], ['450.00', '-450.00']);
  assert.equal(await n(db, 'select count(*) n from acc_payments where voucher_id = $1', [draft.voucher.id]), 0, 'a journal writes no payment row');
  await store.reverseVoucher(sb, 'journal', draft.voucher.id, { reason: 'posted twice', expected_version: posted.voucher.version, date: '2026-12-09' }, ACTOR);
  assert.deepEqual(await ledger(db), mid, 'the reversal puts rent and accrued back');
  assert.equal((await store.listVouchers(sb, 'journal', new URLSearchParams('status=Reversed'))).total, 1);
  await assertBooksBalance(db, 'after the manual journals');
});

/* ── Step 7: the existing screens and reports meet vouchers ────────────────────────────────────────────────────── */

test('integration: the invoice lists the voucher payment with its link; the statement shows the advance and the net; the VAT check counts expense VAT', { skip }, async () => {
  const { postedInvoice } = require('./vouchersTestkit');
  const { payments } = require('./nativeDocuments');
  const statements = require('./partyStatementStore');
  const books = require('./bookReportsStore');
  const db = await vouchersDb();
  const sb = client(db);
  /* 3 x 100 + 15% = 345.00, a receipt of 1000 allocating 300: 700 left on account. */
  const inv = await postedInvoice(db, 'Acme Trading', [{ description: 'Panel', qty: 3, unit_price: 100, tax_rate: 15 }]);
  const draft = await store.saveDraft(sb, 'receipt', { counterpart: 'party', party_name: 'Acme Trading', amount: '1000', money_account_id: db.money.bank, voucher_date: '2026-12-05',
    lines: [{ invoice_id: inv.invoice.id, amount: '300' }] }, ACTOR, { headerKey: 'i1' });
  const receipt = await store.postVoucher(sb, 'receipt', draft.voucher.id, draft.voucher.version, ACTOR);

  const rows = await payments(sb, 'invoice', inv.invoice.id);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].voucher, { id: draft.voucher.id, kind: 'receipt', number: receipt.voucher.voucher_number, href: `/receipts/${draft.voucher.id}` });

  const s = await statements.statement(sb, 'customer', { party: 'Acme Trading' });
  assert.equal(money(s.current_balance), '45.00', 'documents balance: 345 invoiced - 300 allocated');
  assert.deepEqual([s.advances.available, money(s.advances.total), s.advances.vouchers.map(v => v.voucher_number), money(s.advances.net_balance)],
    [true, '700.00', [receipt.voucher.voucher_number], '-655.00'], 'net: 45 owed less 700 on account = 655 owed to the customer');
  /* No double count: the 300 allocated is in the documents balance only (345 - 300 = 45), the 700 advance in the
     advances only (1000 - 300), so the net is exactly what was invoiced less what was received: 345 - 1000. */
  assert.equal(money(Number(s.current_balance) + Number(s.advances.total)), money(345 - 300 + 1000 - 300));
  assert.equal(money(s.advances.net_balance), money(345 - 1000));
  assert.equal(money(s.advances.vouchers[0].allocated), '300.00');

  /* An expense with 15.08 VAT: the VAT check counts it on the input side and still agrees with the ledger. */
  const rent = await account(db, 'rent');
  const exp = await store.saveDraft(sb, 'expense', helper.expensePayload({ voucher_date: '2026-12-06', money_account_id: db.money.cash, party_name: 'Landlord Co', party_vat_number: '300000000000003', supplier_invoice_number: 'LL-9' },
    [{ account_id: rent, amount: '100.50', tax_code_id: TAX_15 }]), ACTOR, { headerKey: 'i2' });
  await store.postVoucher(sb, 'expense', exp.voucher.id, exp.voucher.version, ACTOR);
  const vat = await books.vatCheck(sb, { from: '2026-12-01', to: '2026-12-31' });
  assert.deepEqual([vat.expenses.available, vat.expenses.documents, vat.input.difference, vat.output.difference, vat.agrees], [true, 15.08, 0, 0, true]);
  assert.equal(vat.input.documents, 15.08, 'no bill in this period: the input side is the expense');
  await assertBooksBalance(db, 'after the integration case');
});

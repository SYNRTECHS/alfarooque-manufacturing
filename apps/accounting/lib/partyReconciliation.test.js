'use strict';

/* Party reconciliation (migration v44): per supplier or customer account, the ledger balance against the open
   documents of the register. The database function runs over stand-ins for the ledger balances, the document
   register, the imported document records and the chart. Every figure is made up and worked out beside it, in the
   shape of the real case: a supplier advance that was never allocated to the two invoices it paid. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const store = require('./bookReportsStore');
const { reportTable } = require('./bookReportTables');
const { pgSb } = require('./sourceSettlementsTestkit');

let PGlite = null;
try { ({ PGlite } = require('@electric-sql/pglite')); } catch (_) { /* optional */ }
const V44 = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', 'acc-schema-v44-reconciliation-fixes.sql'), 'utf8');
const V45 = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'supabase', 'acc-schema-v45-party-account-links.sql'), 'utf8');
const skip = !PGlite;

const DDL = `
  create table test_balances (code text, balance numeric);
  create function acc_ledger_balances(p_as_of date, p_branch text default null) returns jsonb language sql stable as $$
    select coalesce(jsonb_object_agg(code, jsonb_build_object('balance', balance)), '{}'::jsonb) from test_balances $$;
  create table acc_document_register (doc_type text, source text, external_id text, doc_date date, balance_amount numeric, in_totals boolean);
  create table erp_financial_source_records (external_id text, record_type text, raw_payload jsonb);
  create table acc_chart_of_accounts (account_code text, name text, name_ar text);
  create table acc_bank_reconciliation_lines (reconciliation_id uuid, src text, entry_key text, line_key text);
  create function acc_ledger_reset_date(p date, b text) returns date language sql stable as $$ select null::date $$;
  create table test_lines (src text, entry_key text, line_key text, entry_date date, entry_no text, reference text, line_description text, entry_description text, debit numeric, credit numeric, entry_order numeric, line_seq numeric, account_code text, is_year_opening boolean);
  create function acc_ledger_eligible_lines(p_branch text) returns setof test_lines language sql stable as $$ select * from test_lines $$;`;

async function fresh() {
  const db = new PGlite();
  await db.exec(DDL);
  /* Ledger, debit positive: Map (131) nets to 0 (a 108,100 advance against two 54,050 invoices); Black Dragon (083) has a debit
     balance of 28,500 (we hold an advance); Wood (002) is owed 440. One account is not in the chart. */
  for (const [c, b] of [['203010000131', 0], ['203010000083', 28500], ['203010000002', -440], ['203010000999', -10], ['203010000000', 0], ['20301', -99999]]) await db.query('insert into test_balances values ($1, $2)', [c, b]);
  for (const [c, n, a] of [['203010000131', 'Map', 'ماب'], ['203010000083', 'Black Dragon', 'التنين'], ['203010000002', 'Wood', 'خشب']]) await db.query('insert into acc_chart_of_accounts values ($1, $2, $3)', [c, n, a]);
  /* [external id, account number, balance, date, in totals, source] */
  const docs = [['d1', '203010000131', 54050, '2026-01-08', true, 'smartlife'], ['d2', '203010000131', 54050, '2026-01-27', true, 'smartlife'],
    ['d3', '203010000002', 440, '2026-02-01', true, 'smartlife'], ['d4', '203010000002', -40, '2026-02-02', true, 'smartlife'],    // a credit note
    ['d5', null, 5, '2026-03-01', true, 'native'], ['d6', '203010000131', 7, '2026-12-30', true, 'smartlife'],                      // after the date
    ['d7', '203010000002', 100, '2026-02-03', false, 'smartlife'], ['d8', '203010000002', 0.001, '2026-02-04', true, 'smartlife']];  // not counted, and rounds to zero
  for (const [id, acc, bal, date, inTotals, src] of docs) {
    await db.query("insert into acc_document_register values ('purchase', $1, $2, $3, $4, $5)", [src, id, date, bal, inTotals]);
    if (src === 'smartlife') await db.query("insert into erp_financial_source_records values ($1, 'purchase_invoice', $2::jsonb)", [id, JSON.stringify({ account_num: acc })]);
  }
  await db.query("insert into acc_document_register values ('sale', 'smartlife', 's1', '2026-01-01', 900, true)");
  await db.query("insert into erp_financial_source_records values ('s1', 'sales_invoice', '{\"customer_id\": \"208\"}')");
  await db.query("insert into test_balances values ('1020100107', 650)");
  await db.exec(V44);
  await db.exec(V45);   // production runs v45 on top of v44
  return db;
}
const call = (db, side, asOf) => db.query('select acc_report_party_reconciliation($1, $2) r', [side, asOf]).then(x => x.rows[0].r);

test('payables: ledger owed against open documents, per account, with the difference and totals', { skip }, async () => {
  const db = await fresh();
  const r = await call(db, 'payables', '2026-12-21');
  assert.deepEqual(r.rows.map(x => x.account_code), ['203010000131', '203010000083', '203010000002', '203010000999', null], 'largest difference first; the heading, the zero control account and the zero-rounding document are not rows');
  const by = Object.fromEntries(r.rows.map(x => [x.account_code ?? 'none', x]));
  /* Map: the ledger nets the advance against both invoices, the register still shows both open */
  assert.deepEqual([by['203010000131'].ledger_owed, by['203010000131'].docs_net, by['203010000131'].difference, by['203010000131'].doc_count], [0, 108100, -108100, 2]);
  assert.equal(by['203010000131'].name, 'Map');
  /* Black Dragon: a debit balance in the ledger (we hold an advance), no open document */
  assert.deepEqual([by['203010000083'].ledger_owed, by['203010000083'].docs_net, by['203010000083'].difference], [-28500, 0, -28500]);
  /* Wood: invoice 440 and a credit note 40 -> net 400; the ledger owes 440; documents not counted or rounding to zero are left out */
  assert.deepEqual([by['203010000002'].ledger_owed, by['203010000002'].docs_gross, by['203010000002'].docs_credits, by['203010000002'].docs_net, by['203010000002'].difference, by['203010000002'].doc_count], [440, 440, -40, 400, 40, 2]);
  assert.equal(by['203010000999'].name, null, 'an account missing from the chart is still reported');
  assert.deepEqual([by.none.docs_net, by.none.doc_count, by.none.difference], [5, 1, -5], 'a document with no account number is one line of its own');
  assert.deepEqual(r.totals, { ledger_owed: -28050, docs_gross: 108545, docs_credits: -40, docs_net: 108505, difference: -136555, parties: 5, parties_with_difference: 5, documents: 5, documents_without_account: 1 });
  assert.equal(Math.round((r.totals.ledger_owed - r.totals.docs_net - r.totals.difference) * 10000), 0, 'the total difference is the sum of the lines');
  await db.close();
});

test('the date limits the documents; receivables place a sales invoice on its customer account through the link table; a bad side or date is refused', { skip }, async () => {
  const db = await fresh();
  const late = await call(db, 'payables', '2026-12-31');
  assert.equal(late.rows.find(x => x.account_code === '203010000131').docs_net, 108107, 'the invoice dated 30 Dec counts once the date reaches it');
  const rec = await call(db, 'receivables', '2026-12-21');
  assert.deepEqual(rec.rows.map(x => [x.account_code, x.ledger_owed, x.docs_net, x.difference]), [['1020100107', 650, 900, -250]]);
  assert.equal(rec.totals.parties_with_difference, 1);
  await assert.rejects(call(db, 'cash', '2026-12-21'), /ACC:INVALID_SIDE/);
  await assert.rejects(call(db, 'payables', null), /ACC:INVALID_DATE/);
  await db.close();
});

test('store and table: the report is the database answer, in both languages, with a total row and its warnings', { skip }, async () => {
  const db = await fresh();
  const sb = pgSb(db);
  const data = await store.partyReconciliation(sb, 'payables', { as_of: '2026-12-21' });
  assert.equal(data.as_of, '2026-12-21'); assert.equal(data.totals.difference, -136555);
  const en = reportTable('reconcile-payables', data, 'en'), ar = reportTable('reconcile-payables', data, 'ar');
  assert.match(en.title, /Payables/); assert.match(ar.title, /الذمم الدائنة/);
  assert.equal(en.rows.at(-1)._kind, 'total'); assert.equal(en.rows.at(-1).difference, -136555);
  assert.equal(en.rows[0].code, '203010000131'); assert.deepEqual(en.rows[0]._drill, { type: 'ledger', account: '203010000131' });
  assert.equal(ar.rows[0].name, 'ماب');
  assert.ok(en.warnings.some(w => /5 of 5 parties differ/.test(w)) && en.warnings.some(w => /no account number/.test(w)));
  assert.ok(en.notes.some(n => /nothing is adjusted/.test(n)), 'the report says it adjusts nothing');
  await db.close();
});

test('v45: re-runnable, 25 customer links, the document\'s own account number wins over a link', { skip }, async () => {
  const db = await fresh();
  await db.exec(V45);
  assert.equal((await db.query('select count(*)::int c from acc_party_account_links')).rows[0].c, 25);
  assert.equal((await db.query("select account_code from acc_party_account_links where source_party_id = '449'")).rows[0].account_code, '1020100273');
  await db.query("update erp_financial_source_records set raw_payload = '{\"customer_id\": \"208\", \"account_num\": \"1020100999\"}' where external_id = 's1'");
  assert.equal((await call(db, 'receivables', '2026-12-21')).rows.find(x => x.docs_net === 900).account_code, '1020100999');
  await db.close();
});

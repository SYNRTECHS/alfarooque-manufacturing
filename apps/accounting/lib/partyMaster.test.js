'use strict';

/* Customer and supplier master (lib/partyMaster.js): the validation rules, and the store against a stand-in database
   that refuses any column the real tables do not have (lib/partyMasterTestkit.js reads the columns from supabase/*.sql). */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const P = require('./partyMaster');
const { tableColumns, strictDb } = require('./partyMasterTestkit');

const ACTOR = '11111111-1111-4111-8111-111111111111';
const VAT = '300000000000003';
const VAT2 = '310123456700003';
const rejects = (promise, status, code) => assert.rejects(promise, error => {
  assert.ok(error instanceof P.PartyError, `expected a PartyError, got ${error && error.message}`);
  assert.equal(error.status, status);
  assert.equal(error.code, code);
  return true;
});

/* ── The real table definitions ────────────────────────────────────────────────────────────────────────────────── */

test('the columns come from the migration files: customers keeps the phone in mobile_number, suppliers have no city or code', () => {
  const customers = tableColumns('customers');
  for (const c of ['full_name', 'company_name', 'company_name_en', 'company_name_ar', 'mobile_number', 'phone2', 'country', 'customer_type', 'status', 'code', 'deleted_at', 'created_by', 'updated_by', 'updated_at']) assert.ok(customers.includes(c), `customers.${c}`);
  assert.equal(customers.includes('phone'), false);
  const suppliers = tableColumns('qt_suppliers');
  for (const c of ['name', 'name_en', 'name_ar', 'phone', 'country', 'payment_terms', 'status', 'deleted_at', 'updated_at']) assert.ok(suppliers.includes(c), `qt_suppliers.${c}`);
  for (const c of ['city', 'code', 'phone2', 'mobile_number', 'full_name']) assert.equal(suppliers.includes(c), false, `qt_suppliers has no ${c}`);
});

test('every column the store reads, searches, orders by or writes exists in the real table', () => {
  for (const kind of ['customer', 'supplier']) {
    const cfg = P.KINDS[kind];
    const real = tableColumns(cfg.table);
    const used = [...P.columnsOf(kind), ...cfg.search, cfg.orderBy, 'deleted_at', 'created_by', 'updated_by', 'status', 'updated_at'];
    assert.deepEqual(used.filter(c => !real.includes(c)), [], `${cfg.table}`);
  }
  assert.deepEqual(['table_name', 'record_id', 'action', 'old_data', 'new_data', 'actor_id', 'ip'].filter(c => !tableColumns(P.AUDIT_TABLE).includes(c)), []);
});

test('the store never deletes a row: the source has no delete call and never writes deleted_at', () => {
  const source = fs.readFileSync(path.join(__dirname, 'partyMaster.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(source, /\.delete\(/);
  assert.doesNotMatch(source, /deleted_at\s*:/);
  assert.doesNotMatch(source, /\.rpc\(/);
});

/* ── Validation ────────────────────────────────────────────────────────────────────────────────────────────────── */

test('the name is required; text is trimmed and inner whitespace collapsed', () => {
  assert.deepEqual(P.validateParty('customer', {}).errors, { name: 'NAME_REQUIRED' });
  assert.deepEqual(P.validateParty('supplier', { name: '   ' }).errors, { name: 'NAME_REQUIRED' });
  assert.deepEqual(P.validateParty('supplier', { name_en: '', name_ar: null }).errors, { name: 'NAME_REQUIRED' });
  const r = P.validateParty('customer', { name: '  Al   Noor \t Trading  ', contact_person: ' Sara ', address: '  12 King Rd \n\n\n\n Jeddah  ' });
  assert.equal(r.ok, true);
  assert.equal(r.value.name, 'Al Noor Trading');
  assert.equal(r.value.name_en, 'Al Noor Trading');
  assert.equal(r.value.name_ar, null);
  assert.equal(r.value.contact_person, 'Sara');
  assert.equal(r.value.address, '12 King Rd\n\nJeddah');
  assert.equal(r.value.customer_type, 'other');           // what QuotePro's new-customer form starts with
});

test('a single name fills the column of its language; an English and an Arabic name are both kept', () => {
  const ar = P.validateParty('supplier', { name: 'مؤسسة النور' }).value;
  assert.deepEqual([ar.name, ar.name_en, ar.name_ar], ['مؤسسة النور', null, 'مؤسسة النور']);
  const both = P.validateParty('supplier', { name_en: 'Al Noor Est.', name_ar: 'مؤسسة النور' }).value;
  assert.deepEqual([both.name, both.name_en, both.name_ar], ['Al Noor Est.', 'Al Noor Est.', 'مؤسسة النور']); // canonical = English, else Arabic
});

test('HTML is refused in every field, not stripped', () => {
  assert.deepEqual(P.validateParty('customer', { name: '<b>Acme</b>' }).errors, { name: 'NO_HTML' });
  assert.deepEqual(P.validateParty('customer', { name_en: 'Acme', name_ar: '<script>' }).errors, { name_ar: 'NO_HTML' });
  const r = P.validateParty('supplier', { name: 'Acme', address: '<img src=x onerror=alert(1)>', notes: 'a > b', contact_person: 'x<y' });
  assert.deepEqual(r.errors, { address: 'NO_HTML', notes: 'NO_HTML', contact_person: 'NO_HTML' });
  assert.equal(r.ok, false);
});

test('a Saudi VAT number, when given, has 15 digits and starts and ends with 3', () => {
  const ok = v => P.validateParty('customer', { name: 'A', vat_number: v });
  assert.equal(ok(VAT).value.vat_number, VAT);
  assert.equal(ok(' 3000 0000-0000 003 ').value.vat_number, VAT);                 // spaces and dashes are not part of it
  assert.equal(ok('٣٠٠٠٠٠٠٠٠٠٠٠٠٠٣').value.vat_number, VAT);                       // Arabic-Indic digits
  assert.equal(ok('').value.vat_number, null);                                    // optional
  assert.equal(ok(undefined).ok, true);
  for (const bad of ['30000000000000', '3000000000000033', '400000000000003', '300000000000004', '30000000000000A', 'abc']) {
    assert.deepEqual(ok(bad).errors, { vat_number: 'VAT_INVALID' }, bad);
  }
  assert.equal(P.isSaudiVat(VAT), true);
  assert.equal(P.isSaudiVat('123456789012345'), false);
});

test('a party outside Saudi Arabia keeps its own tax number; with no country the Saudi rule applies', () => {
  assert.equal(P.validateParty('supplier', { name: 'Gulf Co', country: 'United Arab Emirates', vat_number: '100234567800003' }).value.vat_number, '100234567800003');
  assert.deepEqual(P.validateParty('supplier', { name: 'Gulf Co', country: 'United Arab Emirates', vat_number: '12' }).errors, { vat_number: 'TAX_NUMBER_INVALID' });
  assert.deepEqual(P.validateParty('supplier', { name: 'Gulf Co', vat_number: '100234567800003' }).errors, { vat_number: 'VAT_INVALID' });
  for (const country of ['Saudi Arabia', 'KSA', 'sa', 'السعودية']) assert.deepEqual(P.validateParty('supplier', { name: 'X', country, vat_number: '100234567800003' }).errors, { vat_number: 'VAT_INVALID' }, country);
});

test('email, phone, customer type, length and non-text values', () => {
  const v = extra => P.validateParty('customer', { name: 'A', ...extra });
  assert.equal(v({ email: ' Accounts@Example.com ' }).value.email, 'Accounts@Example.com');
  assert.deepEqual(v({ email: 'not-an-email' }).errors, { email: 'EMAIL_INVALID' });
  assert.equal(v({ phone: '+966 (12) 345-6789' }).value.phone, '+966 (12) 345-6789');
  assert.equal(v({ phone: '٠٥٠١٢٣٤٥٦٧' }).value.phone, '0501234567');
  assert.deepEqual(v({ phone: 'call me' }).errors, { phone: 'PHONE_INVALID' });
  assert.equal(v({ customer_type: 'contractor' }).value.customer_type, 'contractor');
  assert.deepEqual(v({ customer_type: 'vip' }).errors, { customer_type: 'TYPE_INVALID' });
  assert.deepEqual(v({ notes: 'x'.repeat(P.LIMITS.notes + 1) }).errors, { notes: 'TOO_LONG' });
  assert.deepEqual(P.validateParty('customer', { name: 'x'.repeat(201) }).errors, { name: 'TOO_LONG' });
  assert.deepEqual(v({ address: { street: 'x' } }).errors, { address: 'INVALID' });
  assert.deepEqual(P.validateParty('customer', { name: ['A'] }).errors, { name: 'INVALID' });
  assert.equal(P.validateParty('customer', 'not an object').errors.name, 'NAME_REQUIRED');
});

test('fields the kind does not have are ignored, as are system columns', () => {
  const r = P.validateParty('supplier', { name: 'A', city: 'Jeddah', code: 'S-1', status: 'inactive', id: 'x', deleted_at: 'now', full_name: 'B', created_by: ACTOR });
  assert.equal(r.ok, true);
  assert.deepEqual(Object.keys(r.value).sort(), ['name', 'name_ar', 'name_en']);
  assert.deepEqual(P.toRow('customer', { name: 'A', phone: '0500000000' }), { company_name: 'A', mobile_number: '0500000000' });
});

test('an edit checks only what changed: a legacy value that would not pass today does not block another correction', () => {
  const before = { id: 'x', company_name: 'Old Co', company_name_en: 'Old Co', company_name_ar: null, vat_number: '12345', email: 'broken', mobile_number: '0500000000', country: null };
  const r = P.validateParty('customer', { name_en: 'Old Co', name_ar: null, vat_number: '12345', email: 'broken', phone: '0511111111' }, { before });
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { phone: '0511111111' });
  assert.deepEqual(P.validateParty('customer', { vat_number: '99999' }, { before }).errors, { vat_number: 'VAT_INVALID' });  // a changed value is checked
  assert.deepEqual(P.validateParty('customer', { name_en: null, name_ar: null }, { before }).errors, { name: 'NAME_REQUIRED' });
  assert.deepEqual(P.validateParty('customer', { name: 'شركة قديمة' }, { before }).value, { name_ar: 'شركة قديمة' });         // English name kept, so the canonical name is unchanged
});

test('search text cannot break out of the filter', () => {
  assert.equal(P.searchFilter('supplier', '   '), '');
  const f = P.searchFilter('customer', 'a%b,c(d)e"f\\g*h');
  assert.doesNotMatch(f.replace(/\.ilike\.%/g, '').replace(/%(,|$)/g, '$1'), /[%()"\\*]/);
  assert.equal(f.split(',').length, P.KINDS.customer.search.length);
  assert.ok(P.searchFilter('supplier', 'noor').startsWith('name.ilike.%noor%,'));
  assert.deepEqual(P.parseListQuery(new URLSearchParams('page=0&pageSize=99999&status=deleted&q= x ')), { q: 'x', page: 1, pageSize: P.MAX_PAGE_SIZE, status: 'active' });
});

/* ── Store ─────────────────────────────────────────────────────────────────────────────────────────────────────── */

test('create customer: the row QuotePro reads (full_name mirror, mobile_number, active), an audit entry, no unknown column', async () => {
  const db = strictDb();
  const party = await P.createParty(db, 'customer', { name: ' Acme Trading ', phone: '0500000000', vat_number: VAT, email: 'a@acme.test', address: 'King Rd', city: 'Jeddah' }, { actorId: ACTOR, ip: '10.0.0.1' });
  const row = db.tables.customers[0];
  assert.deepEqual([row.full_name, row.company_name, row.company_name_en, row.company_name_ar], ['Acme Trading', 'Acme Trading', 'Acme Trading', null]);
  assert.deepEqual([row.mobile_number, row.vat_number, row.status, row.deleted_at, row.customer_type], ['0500000000', VAT, 'active', null, 'other']);
  assert.deepEqual([row.created_by, row.updated_by], [ACTOR, ACTOR]);
  assert.deepEqual([party.id, party.kind, party.name, party.phone, party.status, party.updated_at], [row.id, 'customer', 'Acme Trading', '0500000000', 'active', row.updated_at]);
  assert.equal('mobile_number' in party, false);
  const [log] = db.tables.qt_audit_logs;
  assert.deepEqual([log.table_name, log.record_id, log.action, log.actor_id, log.ip], ['customers', row.id, 'insert', ACTOR, '10.0.0.1']);
});

test('create supplier: empty fields are left to the column defaults; an actor that is not a uuid is not written', async () => {
  const db = strictDb();
  const party = await P.createParty(db, 'supplier', { name: 'مؤسسة النور', phone: '', email: null }, { actorId: 'not-a-uuid' });
  const write = db.writes.find(w => w.table === 'qt_suppliers');
  assert.deepEqual(Object.keys(write.payload).sort(), ['name', 'name_ar', 'status']);
  const row = db.tables.qt_suppliers[0];
  assert.deepEqual([row.name, row.name_en, row.name_ar, row.country, row.status, row.created_by], ['مؤسسة النور', null, 'مؤسسة النور', 'Saudi Arabia', 'active', null]);
  assert.equal(party.country, 'Saudi Arabia');
});

test('create refuses an invalid party before touching the database', async () => {
  const db = strictDb();
  await assert.rejects(P.createParty(db, 'customer', { name: '', vat_number: '1' }, { actorId: ACTOR }), error => {
    assert.deepEqual([error.status, error.code], [400, 'VALIDATION']);
    assert.deepEqual(error.fields, { name: 'NAME_REQUIRED', vat_number: 'VAT_INVALID' });
    return true;
  });
  assert.equal(db.writes.length, 0);
});

test('a second party with the same name or VAT number is a 409 until the caller confirms it', async () => {
  const db = strictDb();
  const first = await P.createParty(db, 'customer', { name: 'Acme Trading', vat_number: VAT }, { actorId: ACTOR });
  await assert.rejects(P.createParty(db, 'customer', { name: 'ACME  trading' }, { actorId: ACTOR }), error => {
    assert.deepEqual([error.status, error.code, error.match, error.existing.id], [409, 'POSSIBLE_DUPLICATE', 'name', first.id]);
    return true;
  });
  await assert.rejects(P.createParty(db, 'customer', { name: 'Another name', vat_number: VAT }, { actorId: ACTOR }), error => error.code === 'POSSIBLE_DUPLICATE' && error.match === 'vat_number');
  await P.createParty(db, 'customer', { name: 'Acme_Trading' }, { actorId: ACTOR });                  // _ and % are literal, not wildcards
  assert.equal(db.tables.customers.length, 2);
  const branch = await P.createParty(db, 'customer', { name: 'Acme Trading', vat_number: VAT }, { actorId: ACTOR, allowDuplicate: true });
  assert.notEqual(branch.id, first.id);
  assert.equal(db.tables.customers.length, 3);
});

test('list: search over name, VAT number and phone, paged, alphabetical; deleted rows never appear; inactive only on request', async () => {
  const db = strictDb({
    customers: [
      { full_name: 'Zed Co', company_name: 'Zed Co', mobile_number: '0555000111' },
      { full_name: 'Acme Trading', company_name: 'Acme Trading', vat_number: VAT },
      { full_name: 'Deleted Co', company_name: 'Deleted Co', deleted_at: '2026-11-01T00:00:00+00:00' },
      { full_name: 'Dormant Co', company_name: 'Dormant Co', status: 'inactive' },
      { full_name: 'Projects Person', company_name: null, email: 'p@x.test' },                        // created in Projects: no company_name
      { full_name: 'مؤسسة النور', company_name: 'مؤسسة النور', company_name_ar: 'مؤسسة النور' },
    ],
  });
  const all = await P.listParties(db, 'customer', {});
  assert.deepEqual(all.parties.map(p => p.name), ['Acme Trading', 'Projects Person', 'Zed Co', 'مؤسسة النور']);
  assert.deepEqual([all.total, all.page, all.pageSize, all.status], [4, 1, P.PAGE_SIZE, 'active']);
  assert.deepEqual((await P.listParties(db, 'customer', { q: VAT.slice(0, 9) })).parties.map(p => p.name), ['Acme Trading']);
  assert.deepEqual((await P.listParties(db, 'customer', { q: '0555' })).parties.map(p => p.name), ['Zed Co']);
  assert.deepEqual((await P.listParties(db, 'customer', { q: 'النور' })).parties.map(p => p.name), ['مؤسسة النور']);
  assert.deepEqual((await P.listParties(db, 'customer', { q: 'projects' })).parties.map(p => p.name), ['Projects Person']);
  assert.equal((await P.listParties(db, 'customer', { q: 'deleted' })).total, 0);
  assert.equal((await P.listParties(db, 'customer', { q: 'a%,(co)' })).total, 0);                    // sanitised, not an error
  assert.deepEqual((await P.listParties(db, 'customer', { status: 'inactive' })).parties.map(p => [p.name, p.status]), [['Dormant Co', 'inactive']]);
  assert.equal((await P.listParties(db, 'customer', { status: 'all' })).total, 5);
  const page2 = await P.listParties(db, 'customer', new URLSearchParams('page=2&pageSize=3'));
  assert.deepEqual([page2.parties.map(p => p.name), page2.total], [['مؤسسة النور'], 4]);
});

test('read one: an unknown id, a malformed id and a deleted row are all 404', async () => {
  const db = strictDb({ qt_suppliers: [{ name: 'Steel Co' }, { name: 'Gone Co', deleted_at: '2026-11-01T00:00:00+00:00' }] });
  const [live, gone] = db.tables.qt_suppliers;
  assert.equal((await P.getParty(db, 'supplier', live.id)).name, 'Steel Co');
  await rejects(P.getParty(db, 'supplier', gone.id), 404, 'NOT_FOUND');
  await rejects(P.getParty(db, 'supplier', '00000000-0000-4000-8000-999999999999'), 404, 'NOT_FOUND');
  await rejects(P.getParty(db, 'supplier', "1' or '1'='1"), 404, 'NOT_FOUND');
  await rejects(P.getParty(db, 'vendor', live.id), 400, 'UNKNOWN_KIND');
});

test('update: writes only what changed, moves updated_at on, records the change', async () => {
  const db = strictDb();
  const made = await P.createParty(db, 'supplier', { name: 'Steel Co', phone: '0500000000' }, { actorId: ACTOR });
  const writesBefore = db.writes.length;
  const { party, changed } = await P.updateParty(db, 'supplier', made.id, { name_en: 'Steel Co', name_ar: 'شركة الحديد', phone: '0500000000', vat_number: VAT2, payment_terms: '30 days' }, { expectedUpdatedAt: made.updated_at, actorId: ACTOR });
  assert.equal(changed, true);
  const write = db.writes[writesBefore];
  assert.deepEqual(Object.keys(write.payload).sort(), ['name_ar', 'payment_terms', 'updated_at', 'updated_by', 'vat_number']);
  assert.deepEqual([party.name, party.name_ar, party.vat_number, party.payment_terms], ['Steel Co', 'شركة الحديد', VAT2, '30 days']);
  assert.notEqual(party.updated_at, made.updated_at);
  const log = db.tables.qt_audit_logs.at(-1);
  assert.deepEqual([log.action, log.old_data.vat_number, log.new_data.vat_number], ['update', null, VAT2]);
});

test('update with nothing changed writes nothing', async () => {
  const db = strictDb();
  const made = await P.createParty(db, 'customer', { name: 'Acme', phone: '0500000000' }, { actorId: ACTOR });
  const count = db.writes.length;
  const r = await P.updateParty(db, 'customer', made.id, { name_en: 'Acme', name_ar: '', phone: '0500000000' }, { expectedUpdatedAt: made.updated_at, actorId: ACTOR });
  assert.deepEqual([r.changed, r.party.updated_at, db.writes.length], [false, made.updated_at, count]);
});

test('a stale edit is refused with 409 and the current row; the version is required and must be a timestamp', async () => {
  const db = strictDb();
  const made = await P.createParty(db, 'customer', { name: 'Acme' }, { actorId: ACTOR });
  db.touch('customers', made.id, { mobile_number: '0599999999' });                                    // QuotePro saved it meanwhile
  await assert.rejects(P.updateParty(db, 'customer', made.id, { email: 'a@acme.test' }, { expectedUpdatedAt: made.updated_at, actorId: ACTOR }), error => {
    assert.deepEqual([error.status, error.code, error.current.phone], [409, 'STALE', '0599999999']);
    return true;
  });
  assert.equal(db.tables.customers[0].email, null);
  await rejects(P.updateParty(db, 'customer', made.id, { email: 'a@acme.test' }, { actorId: ACTOR }), 400, 'VERSION_REQUIRED');
  await rejects(P.updateParty(db, 'customer', made.id, { email: 'a@acme.test' }, { expectedUpdatedAt: 'yesterday', actorId: ACTOR }), 400, 'VERSION_INVALID');
  await rejects(P.updateParty(db, 'customer', made.id, { email: 'a@acme.test' }, { expectedUpdatedAt: "2026-12-01T08:00:01+00:00' or 1=1", actorId: ACTOR }), 400, 'VERSION_INVALID');
});

test('two edits from the same version: the first wins, the second is 409 even when the row changes between its read and its write', async () => {
  const db = strictDb();
  const made = await P.createParty(db, 'supplier', { name: 'Steel Co' }, { actorId: ACTOR });
  const version = made.updated_at;
  await P.updateParty(db, 'supplier', made.id, { phone: '0511111111' }, { expectedUpdatedAt: version, actorId: ACTOR });
  await rejects(P.updateParty(db, 'supplier', made.id, { phone: '0522222222' }, { expectedUpdatedAt: version, actorId: ACTOR }), 409, 'STALE');
  assert.equal(db.tables.qt_suppliers[0].phone, '0511111111');

  /* The guard is in the UPDATE itself, not only in the read before it. */
  const racing = strictDb();
  const row = await P.createParty(racing, 'supplier', { name: 'Race Co' }, { actorId: ACTOR });
  const realFrom = racing.from;
  let armed = true;
  racing.from = table => {
    const builder = realFrom(table);
    const update = builder.update;
    builder.update = payload => { if (armed && table === 'qt_suppliers') { armed = false; racing.touch('qt_suppliers', row.id, { email: 'other@x.test' }); } return update(payload); };
    return builder;
  };
  await rejects(P.updateParty(racing, 'supplier', row.id, { phone: '0533333333' }, { expectedUpdatedAt: row.updated_at, actorId: ACTOR }), 409, 'STALE');
  assert.deepEqual([racing.tables.qt_suppliers[0].phone, racing.tables.qt_suppliers[0].email], [null, 'other@x.test']);
});

test('customers: full_name follows the company name only while it mirrors it', async () => {
  const db = strictDb({ customers: [{ full_name: 'Acme', company_name: 'Acme', company_name_en: 'Acme' }, { full_name: 'Ahmed Ali', company_name: 'Ali Est.', company_name_en: 'Ali Est.' }] });
  const [mirror, person] = db.tables.customers;
  await P.updateParty(db, 'customer', mirror.id, { name_en: 'Acme Trading' }, { expectedUpdatedAt: mirror.updated_at, actorId: ACTOR });
  await P.updateParty(db, 'customer', person.id, { name_en: 'Ali Establishment' }, { expectedUpdatedAt: person.updated_at, actorId: ACTOR });
  assert.deepEqual([mirror.full_name, mirror.company_name], ['Acme Trading', 'Acme Trading']);
  assert.deepEqual([person.full_name, person.company_name], ['Ahmed Ali', 'Ali Establishment']);
});

test('deactivate and reactivate go through status; the row stays, deleted_at stays empty, a stale request is 409', async () => {
  const db = strictDb();
  const made = await P.createParty(db, 'customer', { name: 'Acme' }, { actorId: ACTOR });
  await rejects(P.setPartyStatus(db, 'customer', made.id, 'inactive', { actorId: ACTOR }), 400, 'VERSION_REQUIRED');
  await rejects(P.setPartyStatus(db, 'customer', made.id, 'archived', { expectedUpdatedAt: made.updated_at, actorId: ACTOR }), 400, 'STATUS_INVALID');
  const off = await P.setPartyStatus(db, 'customer', made.id, 'inactive', { expectedUpdatedAt: made.updated_at, actorId: ACTOR });
  assert.deepEqual([off.changed, off.party.status, db.tables.customers.length, db.tables.customers[0].status, db.tables.customers[0].deleted_at], [true, 'inactive', 1, 'inactive', null]);
  assert.equal(db.tables.qt_audit_logs.at(-1).action, 'status');
  assert.equal((await P.listParties(db, 'customer', {})).total, 0);
  assert.equal((await P.getParty(db, 'customer', made.id)).status, 'inactive');                       // still readable
  await rejects(P.setPartyStatus(db, 'customer', made.id, 'active', { expectedUpdatedAt: made.updated_at, actorId: ACTOR }), 409, 'STALE');
  const again = await P.setPartyStatus(db, 'customer', made.id, 'inactive', { expectedUpdatedAt: off.party.updated_at, actorId: ACTOR });
  assert.equal(again.changed, false);
  const on = await P.setPartyStatus(db, 'customer', made.id, 'active', { expectedUpdatedAt: off.party.updated_at, actorId: ACTOR });
  assert.deepEqual([on.party.status, (await P.listParties(db, 'customer', {})).total], ['active', 1]);
});

test('a row deleted in QuotePro cannot be edited or reactivated here', async () => {
  const db = strictDb({ qt_suppliers: [{ name: 'Gone Co', deleted_at: '2026-11-01T00:00:00+00:00' }] });
  const [gone] = db.tables.qt_suppliers;
  await rejects(P.updateParty(db, 'supplier', gone.id, { phone: '0500000000' }, { expectedUpdatedAt: gone.updated_at, actorId: ACTOR }), 404, 'NOT_FOUND');
  await rejects(P.setPartyStatus(db, 'supplier', gone.id, 'active', { expectedUpdatedAt: gone.updated_at, actorId: ACTOR }), 404, 'NOT_FOUND');
  assert.equal(db.writes.length, 0);
});

test('a database failure becomes a 500 whose message says nothing about the database', async t => {
  t.mock.method(console, 'error', () => {});
  const db = strictDb();
  for (const run of [
    () => { db.failNext('customers'); return P.listParties(db, 'customer', {}); },
    () => { db.failNext('customers'); return P.createParty(db, 'customer', { name: 'Acme' }, { actorId: ACTOR, allowDuplicate: true }); },
    () => { db.failNext('qt_suppliers', { code: '42P01', message: 'relation "public.qt_suppliers" does not exist' }); return P.getParty(db, 'supplier', '00000000-0000-4000-8000-000000000001'); },
  ]) {
    await assert.rejects(run(), error => {
      assert.deepEqual([error.status, error.code], [500, 'DATABASE']);
      assert.doesNotMatch(error.message, /column|relation|customers|qt_|secret|schema/i);
      return true;
    });
  }
  assert.ok(console.error.mock.calls.length >= 3, 'the database wording is logged on the server');
});

test('a failed audit entry does not undo or fail the write', async t => {
  t.mock.method(console, 'error', () => {});
  const db = strictDb();
  db.failNext('qt_audit_logs', { code: '42501', message: 'permission denied for table qt_audit_logs' });
  const party = await P.createParty(db, 'supplier', { name: 'Steel Co' }, { actorId: ACTOR });
  assert.equal(db.tables.qt_suppliers[0].id, party.id);
  assert.equal(db.tables.qt_audit_logs.length, 0);
});

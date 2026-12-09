'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PRIMARY, matrixModules, versionOf, normalizeOverride, applyOverrides, buildMatrix } = require('./permissionMatrix');

test('matrix lists the requested modules first, in order, then every other Accounting module', () => {
  const ids = matrixModules().map(m => m.id);
  assert.deepEqual(ids.slice(0, PRIMARY.length), PRIMARY);
  assert.ok(ids.includes('dashboard') && ids.includes('users'));
  assert.equal(new Set(ids).size, ids.length);
});

test('an override never grants an action without View', () => {
  assert.deepEqual(normalizeOverride({ view: false, add: true, post: true, print: true }), {
    view: false, add: false, edit: false, delete: false,
    miscellaneous: { post: false, reverse: false, payment: false, print: false, export: false, manage: false },
  });
  const o = normalizeOverride({ view: true, add: true, edit: 'yes', export: true });
  assert.equal(o.add, true); assert.equal(o.edit, false); assert.equal(o.miscellaneous.export, true);
});

test('applyOverrides keeps untouched modules, removes overrides set to null and reports only real changes', () => {
  const current = { purchases: 'view_only', vat: { view: true, add: false, edit: false, delete: false, miscellaneous: {} } };
  const { next, changes } = applyOverrides(current, { 'sales-invoices': { view: true, add: true }, purchases: null });
  assert.equal(next.vat, current.vat);
  assert.equal(next.purchases, undefined);
  assert.equal(next['sales-invoices'].add, true);
  assert.deepEqual(changes.map(c => c.moduleId).sort(), ['purchases', 'sales-invoices']);
  assert.equal(applyOverrides(next, { 'sales-invoices': { view: true, add: true } }).changes.length, 0);
});

test('applyOverrides rejects unknown modules and the Users module', () => {
  assert.throws(() => applyOverrides({}, { nope: { view: true } }), /Unknown module/);
  assert.throws(() => applyOverrides({}, { users: { view: true } }), /administrators/);
  assert.throws(() => applyOverrides({}, []), /overrides/);
});

test('buildMatrix: role values are inherited, an override replaces them, administrators get everything', () => {
  const access = { purchases: normalizeOverride({ view: true }) };
  const rows = buildMatrix({ admin: false, role: 'readonly', moduleAccess: access, savedRows: [] });
  const sales = rows.find(r => r.id === 'sales-invoices');
  const purchases = rows.find(r => r.id === 'purchases');
  assert.equal(sales.source, 'role_default'); assert.equal(sales.effective.view, true); assert.equal(sales.effective.add, false);
  assert.equal(purchases.source, 'user_override'); assert.equal(purchases.effective.edit, false); assert.equal(purchases.effective.print, false);
  const admin = buildMatrix({ admin: true, role: 'admin', moduleAccess: {}, savedRows: [] });
  assert.ok(admin.every(r => Object.values(r.effective).every(Boolean)));
});

test('version changes whenever the stored overrides change, independent of key order', () => {
  assert.equal(versionOf({ a: 1, b: 2 }), versionOf({ b: 2, a: 1 }));
  assert.notEqual(versionOf({ a: 1 }), versionOf({ a: 2 }));
  assert.equal(versionOf(null), versionOf({}));
});

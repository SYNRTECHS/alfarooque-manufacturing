'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { APPS, ROLES, modulesFor, levelToActions, defaultPermission, moduleFromPath } = require('./permissionRegistry');

test('uses QuotePro current role list in every application', () => {
  assert.deepEqual(ROLES, ['admin', 'manager', 'sales', 'estimator', 'accountant', 'production', 'readonly']);
  assert.equal(APPS.length, 6);
  for (const app of APPS) assert.ok(modulesFor(app).some(module => module.id === 'users'));
});

test('maps simplified levels to exact View/Add/Edit/Delete semantics', () => {
  assert.deepEqual(levelToActions('view_only'), { view: true, add: false, edit: false, delete: false });
  assert.deepEqual(levelToActions('view_edit'), { view: true, add: false, edit: true, delete: false });
  assert.deepEqual(levelToActions('full_access'), { view: true, add: true, edit: true, delete: true });
});

test('keeps Users administration denied to non-admin roles', () => {
  for (const role of ROLES.filter(role => role !== 'admin')) {
    assert.deepEqual(defaultPermission(role, 'accounting', 'users'), { view: false, add: false, edit: false, delete: false, miscellaneous: {} });
  }
  assert.equal(defaultPermission('admin', 'accounting', 'users').delete, true);
});

test('module registry follows active application paths and aliases', () => {
  assert.equal(moduleFromPath('inventory', '/api/products/123'), 'products');
  assert.equal(moduleFromPath('cars', '/api/cars/123'), 'vehicles');
  assert.equal(moduleFromPath('cars', '/api/insurance'), 'insurance');
  assert.equal(moduleFromPath('cars', '/api/inspection'), 'inspection');
  assert.equal(moduleFromPath('cars', '/api/expiry-alerts'), 'alerts');
  assert.equal(moduleFromPath('cars', '/api/alert-settings/recipients'), 'alerts');
  assert.equal(moduleFromPath('quotation', '/api/material-categories'), 'materials');
  assert.equal(moduleFromPath('accounting', '/api/invoices/123'), 'sales-invoices');
  assert.equal(modulesFor('crm').some(module => module.id === 'restaurants'), false);
});

test('extended actions fall back to the stored action they used to require', () => {
  const { expandActions } = require('./permissionRegistry');
  const viewEdit = { ...levelToActions('view_edit'), miscellaneous: {} };
  assert.deepEqual(expandActions(viewEdit), { view: true, add: false, edit: true, delete: false, post: true, reverse: true, payment: true, print: true, export: true, manage: false });
  const viewOnly = { ...levelToActions('view_only'), miscellaneous: {} };
  assert.equal(expandActions(viewOnly).post, false);
  assert.equal(expandActions(viewOnly).print, true);
});

test('explicit extended actions override the fallback but never exceed View', () => {
  const { expandActions } = require('./permissionRegistry');
  const p = { view: true, add: true, edit: true, delete: false, miscellaneous: { post: false, export: false, manage: true } };
  const a = expandActions(p);
  assert.equal(a.post, false); assert.equal(a.export, false); assert.equal(a.manage, true); assert.equal(a.reverse, true);
  const noView = { view: false, add: false, edit: false, delete: false, miscellaneous: { post: true, print: true } };
  assert.equal(expandActions(noView).post, false); assert.equal(expandActions(noView).print, false);
  assert.equal(Object.values(expandActions(null, true)).every(Boolean), true);
});

test('accounting maps receipts, journals and sync to their own modules; other apps unchanged', () => {
  assert.equal(moduleFromPath('accounting', '/api/smartlife/sync'), 'sync');
  assert.equal(moduleFromPath('accounting', '/smartlife/cash-receipts'), 'receipts');
  assert.equal(moduleFromPath('accounting', '/smartlife/daily-move'), 'journals');
  assert.equal(moduleFromPath('accounting', '/api/invoices/register'), 'sales-invoices');
  assert.equal(moduleFromPath('accounting', '/api/bills/register'), 'purchases');
  assert.equal(moduleFromPath('accounting', '/purchase-invoices'), 'purchases');
  assert.equal(moduleFromPath('crm', '/api/smartlife/sync'), 'settings');
});

test('Accounting carries the Human Resources modules as explicit-grant modules; other apps are unchanged', () => {
  const { isExplicitModule } = require('./permissionRegistry');
  const HR = ['hr_dashboard', 'hr_employees', 'hr_org_structure', 'hr_documents', 'hr_salary', 'hr_settings'];
  const accounting = modulesFor('accounting');
  for (const id of HR) {
    const module = accounting.find(m => m.id === id);
    assert.ok(module, id);
    assert.deepEqual([module.category, module.explicit], ['hr', true]);
    assert.equal(isExplicitModule('accounting', id), true);
  }
  /* Every other module keeps its old shape (no `explicit` key) and every other app has no HR module. */
  for (const app of APPS) {
    for (const module of modulesFor(app).filter(m => !HR.includes(m.id))) assert.deepEqual(Object.keys(module), ['category', 'id', 'label'], `${app}/${module.id}`);
    if (app !== 'accounting') assert.equal(modulesFor(app).some(m => m.category === 'hr'), false);
  }
  assert.equal(isExplicitModule('accounting', 'sales-invoices'), false);
  assert.equal(isExplicitModule('crm', 'hr_employees'), false);
});

test('no role but admin receives an HR module by default, including manager (which is otherwise full access)', () => {
  const none = { view: false, add: false, edit: false, delete: false, miscellaneous: {} };
  for (const role of ROLES.filter(r => r !== 'admin')) {
    for (const id of ['hr_dashboard', 'hr_employees', 'hr_org_structure', 'hr_documents', 'hr_salary', 'hr_settings']) {
      assert.deepEqual(defaultPermission(role, 'accounting', id), none, `${role}/${id}`);
    }
  }
  assert.equal(defaultPermission('admin', 'accounting', 'hr_salary').view, true);
  /* Unchanged defaults elsewhere. */
  assert.equal(defaultPermission('manager', 'accounting', 'sales-invoices').delete, true);
  assert.equal(defaultPermission('accountant', 'accounting', 'journals').edit, true);
});

test('HR paths resolve to their modules; self-service and lookups belong to none', () => {
  for (const [p, module] of [
    ['/hr', 'hr_dashboard'], ['/api/hr/dashboard', 'hr_dashboard'], ['/hr/employees', 'hr_employees'], ['/hr/employees/new', 'hr_employees'],
    ['/hr/employees/inactive', 'hr_employees'], ['/api/hr/employees/123/history', 'hr_employees'], ['/hr/org', 'hr_org_structure'],
    ['/api/hr/org/branch', 'hr_org_structure'], ['/hr/documents', 'hr_documents'], ['/api/hr/documents/1/file', 'hr_documents'],
    ['/api/hr/me', null], ['/api/hr/lookups', null],
  ]) assert.equal(moduleFromPath('accounting', p), module, p);
  assert.equal(moduleFromPath('crm', '/hr/employees'), null);
  assert.equal(moduleFromPath('accounting', '/dashboard'), 'dashboard');
});

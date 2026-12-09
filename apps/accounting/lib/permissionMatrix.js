'use strict';

/* Settings -> Accounting Users & Permissions.

   Reuses the existing model, nothing new to keep in step:
     - a user's role in Accounting:           app_permissions.app_role
     - what that role may do per module:       erp_role_permissions (saved) or defaultPermission (built in)
     - per-user exceptions:                    app_permissions.module_access[moduleId] (an override replaces the role
                                               value for that module, exactly as moduleAuthorization already reads it)
   Every request re-reads these rows, so a saved change applies to signed-in users on their next request.

   Only an administrator can change permissions; nobody can change their own row, and administrators (platform or
   Accounting admin) are always full access, so this page can never remove the last administrator. */

const crypto = require('crypto');
const { ACTIONS, EXTENDED_ACTIONS, modulesFor, defaultPermission, expandActions, levelToActions } = require('../../shared/permissionRegistry');

/* An override may still be a legacy level string ('view_only' ...), read the same way moduleAuthorization does. */
function asPermission(raw) { return typeof raw === 'string' ? { ...levelToActions(raw), miscellaneous: {} } : raw; }

const APP_ID = 'accounting';
const ALL_ACTIONS = [...ACTIONS, ...EXTENDED_ACTIONS];
/* The modules staff asked to see first, in this order; every other Accounting module follows. */
const PRIMARY = ['sales-invoices', 'purchases', 'customers', 'suppliers', 'products', 'warehouses', 'inventory', 'payments',
  'receipts', 'journals', 'accounts', 'financial-reports', 'vat', 'sync', 'settings'];

function matrixModules() {
  const all = modulesFor(APP_ID);
  const byId = new Map(all.map(m => [m.id, m]));
  return [...PRIMARY.filter(id => byId.has(id)).map(id => byId.get(id)), ...all.filter(m => !PRIMARY.includes(m.id))];
}

function versionOf(moduleAccess) {
  const stable = JSON.stringify(Object.keys(moduleAccess || {}).sort().map(k => [k, moduleAccess[k]]));
  return crypto.createHash('sha256').update(stable).digest('hex').slice(0, 16);
}

/* Checkbox values -> the stored override shape ({view,add,edit,delete,miscellaneous:{...}}). Nothing without View. */
function normalizeOverride(input) {
  if (!input || typeof input !== 'object') return null;
  const view = input.view === true;
  const base = {};
  for (const a of ACTIONS) base[a] = view && input[a] === true;
  base.view = view;
  const miscellaneous = {};
  for (const a of EXTENDED_ACTIONS) miscellaneous[a] = view && input[a] === true;
  return { ...base, miscellaneous };
}

/* Applies a PUT body to the current module_access. Returns the new object and the per-module changes for the audit
   log; throws a 400-style error for anything outside the registry. Keys for modules not in the body are kept. */
function applyOverrides(current, overrides) {
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw badRequest('Send overrides as { moduleId: permissions | null }.');
  const known = new Set(modulesFor(APP_ID).map(m => m.id));
  const next = { ...(current || {}) };
  const changes = [];
  for (const [moduleId, value] of Object.entries(overrides)) {
    if (!known.has(moduleId)) throw badRequest(`Unknown module: ${moduleId}.`);
    if (moduleId === 'users') throw badRequest('Users administration is limited to administrators and cannot be granted here.');
    const before = Object.prototype.hasOwnProperty.call(next, moduleId) ? next[moduleId] : null;
    const after = value === null ? null : normalizeOverride(value);
    if (value !== null && !after) throw badRequest(`Invalid permissions for ${moduleId}.`);
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    if (after === null) delete next[moduleId]; else next[moduleId] = after;
    changes.push({ moduleId, before, after });
  }
  return { next, changes };
}

function badRequest(message) { const e = new Error(message); e.status = 400; return e; }

function rolePermission(role, moduleId, savedRows) {
  const saved = savedRows.find(r => r.role === role && r.module_id === moduleId);
  return saved ? { view: !!saved.can_view, add: !!saved.can_add, edit: !!saved.can_edit, delete: !!saved.can_delete, miscellaneous: saved.miscellaneous || {} }
    : defaultPermission(role, APP_ID, moduleId);
}

/* The matrix for one user: inherited (role) and override side by side, plus what is in effect. */
function buildMatrix({ admin, role, moduleAccess, savedRows }) {
  return matrixModules().map(m => {
    const inherited = expandActions(rolePermission(role, m.id, savedRows), admin);
    const raw = moduleAccess && moduleAccess[m.id];
    const override = raw ? expandActions(asPermission(raw), false) : null;
    const effective = admin ? expandActions(null, true) : (override || inherited);
    return { id: m.id, label: m.label, category: m.category, inherited, override, effective,
      source: admin ? 'admin' : raw ? 'user_override' : savedRows.some(r => r.role === role && r.module_id === m.id) ? 'saved_role' : 'role_default' };
  });
}

module.exports = { APP_ID, ALL_ACTIONS, PRIMARY, matrixModules, versionOf, normalizeOverride, applyOverrides, buildMatrix, rolePermission };

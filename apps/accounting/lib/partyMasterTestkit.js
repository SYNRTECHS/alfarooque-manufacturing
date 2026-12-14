'use strict';

/* Test support for the customer and supplier master (lib/partyMaster.js).

   strictDb() is a stand-in for the Supabase client that behaves like PostgREST where it matters here: it refuses a
   table it does not know and any column the real table does not have, in a select list, a filter, an order or a
   written row. The column sets are not typed in by hand: tableColumns() reads them from the migration files under
   supabase/, so the store is checked against the definitions production was built from. A misnamed column is the
   failure ERP_ERRORS.md records several times (see also apps/shared/userAdminCreate.test.js). */

const fs = require('fs');
const path = require('path');

const SQL_DIR = path.join(__dirname, '..', '..', '..', 'supabase');
/* The files that define each table, in the order they were applied. */
const SOURCES = {
  customers: ['apps-schema-v3.sql', 'apps-schema-v9-shared-customers.sql'],
  qt_suppliers: ['quotation-schema.sql', 'quotation-schema-v3.sql', 'quotation-schema-v4-single-language.sql', 'quotation-schema-v5-fix.sql', 'quotation-schema-v6-bilingual.sql'],
  qt_audit_logs: ['quotation-schema.sql'],
};
const NOT_COLUMNS = /^(primary|unique|constraint|check|foreign|exclude|like)$/i;

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; } else current += ch;
  }
  parts.push(current);
  return parts;
}

/* Column names of a table after its create statement and every later add/drop column, read from the SQL files. */
function tableColumns(table) {
  const name = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const columns = new Set();
  for (const file of SOURCES[table]) {
    const sql = fs.readFileSync(path.join(SQL_DIR, file), 'utf8').replace(/--[^\n]*/g, '');
    const create = new RegExp(`create\\s+table\\s+(?:if\\s+not\\s+exists\\s+)?(?:public\\.)?${name}\\s*\\(`, 'i').exec(sql);
    if (create) {
      let depth = 1;
      let i = create.index + create[0].length;
      const start = i;
      while (depth > 0 && i < sql.length) { if (sql[i] === '(') depth += 1; else if (sql[i] === ')') depth -= 1; i += 1; }
      for (const part of splitTopLevel(sql.slice(start, i - 1))) {
        const m = /^\s*"?([a-z_][a-z0-9_]*)"?\s/i.exec(part + ' ');
        if (m && !NOT_COLUMNS.test(m[1])) columns.add(m[1].toLowerCase());
      }
    }
    for (const statement of sql.matchAll(new RegExp(`alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?(?:public\\.)?${name}\\b([^;]*);`, 'gi'))) {
      for (const change of statement[1].matchAll(/(add|drop)\s+column\s+(?:if\s+(?:not\s+)?exists\s+)?"?([a-z_][a-z0-9_]*)"?/gi)) {
        if (change[1].toLowerCase() === 'add') columns.add(change[2].toLowerCase()); else columns.delete(change[2].toLowerCase());
      }
    }
  }
  return [...columns];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_COLUMNS = ['id', 'created_by', 'updated_by', 'actor_id', 'record_id'];
const DEFAULTS = {
  customers: () => ({ status: 'active', deleted_at: null }),
  qt_suppliers: () => ({ status: 'active', deleted_at: null, country: 'Saudi Arabia', currency: 'SAR', contacts: [], categories: [] }),
  qt_audit_logs: () => ({}),
};
const NOT_NULL = { customers: ['full_name', 'status'], qt_suppliers: ['status'], qt_audit_logs: ['table_name', 'action'] };

function likeToRegex(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) { out += pattern[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); i += 1; }
    else if (ch === '%' || ch === '*') out += '.*';
    else if (ch === '_') out += '.';
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}

function strictDb(seed = {}) {
  const columns = Object.fromEntries(Object.keys(SOURCES).map(t => [t, tableColumns(t)]));
  const tables = Object.fromEntries(Object.keys(SOURCES).map(t => [t, []]));
  const writes = [];      // every insert and update that reached the table: { table, op, payload }
  const failures = [];    // queued by failNext()
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  let serial = 0;
  const now = () => { clock += 1000; return new Date(clock).toISOString().replace('Z', '+00:00'); };
  const uuid = () => `00000000-0000-4000-8000-${String(serial += 1).padStart(12, '0')}`;

  const missing = (table, names) => {
    const bad = names.find(n => !columns[table].includes(n));
    return bad ? { code: '42703', message: `column ${table}.${bad} does not exist` } : null;
  };
  const typeError = (table, row) => {
    for (const c of UUID_COLUMNS) if (row[c] != null && columns[table].includes(c) && !(c === 'id' && table === 'qt_audit_logs') && !UUID_RE.test(String(row[c]))) return { code: '22P02', message: `invalid input syntax for type uuid: "${row[c]}"` };
    for (const c of NOT_NULL[table]) if (row[c] == null) return { code: '23502', message: `null value in column "${c}" of relation "${table}" violates not-null constraint` };
    return null;
  };
  const sameValue = (column, a, b) => (/_at$/.test(column) && a != null && b != null ? Date.parse(a) === Date.parse(b) : String(a) === String(b));

  function insertRow(table, payload) {
    const row = { id: table === 'qt_audit_logs' ? (serial += 1) : uuid(), ...DEFAULTS[table](), ...payload };
    const stamp = now();
    if (columns[table].includes('created_at') && row.created_at == null) row.created_at = stamp;
    if (columns[table].includes('updated_at') && row.updated_at == null) row.updated_at = stamp;
    for (const c of columns[table]) if (row[c] === undefined) row[c] = null;
    return row;
  }
  for (const [table, rows] of Object.entries(seed)) for (const row of rows) tables[table].push(insertRow(table, row));

  function from(table) {
    const s = { op: 'select', select: null, filters: [], order: [], range: null, limit: null, payload: null, count: false, error: null };
    if (!tables[table]) s.error = { code: '42P01', message: `relation "public.${table}" does not exist` };
    const check = names => { if (!s.error && tables[table]) s.error = missing(table, names); };
    const project = rows => {
      if (!s.select || s.select === '*') return rows.map(r => ({ ...r }));
      const names = s.select.split(',').map(c => c.trim());
      return rows.map(r => Object.fromEntries(names.map(c => [c, r[c]])));
    };
    function run() {
      if (failures.length && failures[0].table === table) return { data: null, error: failures.shift().error, count: null };
      if (s.error) return { data: null, error: s.error, count: null };
      const rows = tables[table].filter(row => s.filters.every(f => f(row)));
      if (s.op === 'insert') {
        const row = insertRow(table, s.payload);
        const problem = typeError(table, row);
        if (problem) return { data: null, error: problem, count: null };
        tables[table].push(row);
        writes.push({ table, op: 'insert', payload: { ...s.payload } });
        return { data: s.select ? project([row]) : null, error: null, count: null };
      }
      if (s.op === 'update') {
        const problem = rows.length ? typeError(table, { ...rows[0], ...s.payload }) : null;
        if (problem) return { data: null, error: problem, count: null };
        for (const row of rows) {
          Object.assign(row, s.payload);
          if (table === 'customers') row.updated_at = now();   // trg_customers_touch (apps-schema-v3.sql)
        }
        if (rows.length) writes.push({ table, op: 'update', payload: { ...s.payload } });
        return { data: s.select ? project(rows) : null, error: null, count: null };
      }
      const sorted = [...rows].sort((a, b) => {
        for (const [column, ascending] of s.order) {
          if (a[column] == null && b[column] == null) continue;
          if (a[column] == null) return 1;
          if (b[column] == null) return -1;
          const cmp = String(a[column]).localeCompare(String(b[column]), 'en', { sensitivity: 'base' });
          if (cmp) return ascending ? cmp : -cmp;
        }
        return 0;
      });
      let page = sorted;
      if (s.range) page = page.slice(s.range[0], s.range[1] + 1);
      if (s.limit != null) page = page.slice(0, s.limit);
      return { data: project(page), error: null, count: s.count ? sorted.length : null };
    }
    const b = {
      select(cols = '*', options) { s.select = cols; if (options && options.count) s.count = true; if (cols !== '*') check(cols.split(',').map(c => c.trim())); return b; },
      eq(c, v) { check([c]); s.filters.push(r => sameValue(c, r[c], v)); return b; },
      neq(c, v) { check([c]); s.filters.push(r => !sameValue(c, r[c], v)); return b; },
      is(c, v) { check([c]); s.filters.push(r => (v === null ? r[c] == null : r[c] === v)); return b; },
      ilike(c, pattern) { check([c]); const re = likeToRegex(pattern); s.filters.push(r => r[c] != null && re.test(String(r[c]))); return b; },
      or(filter) {
        const tests = filter.split(',').map(item => {
          const m = /^([a-z_][a-z0-9_]*)\.ilike\.(.*)$/i.exec(item);
          if (!m) { if (!s.error) s.error = { code: 'PGRST100', message: `failed to parse logic tree ((${filter}))` }; return () => false; }
          check([m[1]]);
          const re = likeToRegex(m[2]);
          return r => r[m[1]] != null && re.test(String(r[m[1]]));
        });
        s.filters.push(r => tests.some(t => t(r)));
        return b;
      },
      order(c, options) { check([c]); s.order.push([c, !options || options.ascending !== false]); return b; },
      range(a, z) { s.range = [a, z]; return b; },
      limit(n) { s.limit = n; return b; },
      insert(payload) { s.op = 'insert'; s.payload = payload; check(Object.keys(payload)); return b; },
      update(payload) { s.op = 'update'; s.payload = payload; check(Object.keys(payload)); return b; },
      single() { const r = run(); if (r.error) return Promise.resolve(r); return Promise.resolve(r.data && r.data.length === 1 ? { data: r.data[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }); },
      maybeSingle() { const r = run(); if (r.error) return Promise.resolve(r); return Promise.resolve(r.data && r.data.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } } : { data: (r.data && r.data[0]) || null, error: null }); },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  }

  return {
    from, tables, columns, writes,
    /* The next statement on `table` fails the way the database would, with its own wording. */
    failNext(table, error = { code: '42703', message: `column ${table}.secret_internal_column does not exist` }) { failures.push({ table, error }); },
    /* What QuotePro or Projects does to a row behind Accounting's back. */
    touch(table, id, patch) { const row = tables[table].find(r => r.id === id); Object.assign(row, patch, { updated_at: now() }); return row; },
  };
}

module.exports = { SOURCES, tableColumns, strictDb, likeToRegex };

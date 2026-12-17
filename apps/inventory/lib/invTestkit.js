'use strict';

/* Test support for the Inventory app. Never imported by application code.

   strictDb() stands in for the Supabase client and behaves like PostgREST and Postgres where it matters for the
   defects ERP_ERRORS.md records: it refuses a table it does not know, any column the table does not have (in a select
   list, a filter, an order or a written row), a value of the wrong type for a uuid or numeric column, a missing
   NOT NULL value, a foreign key that points at no row, a value outside an "in (...)" check and a duplicate in a unique
   column. Nothing is typed in by hand: parseSchema() reads the tables from the migration files under supabase/, so
   code is checked against the definitions production was built from (same idea as
   apps/accounting/lib/partyMasterTestkit.js and apps/shared/userAdminCreate.test.js). */

const fs = require('fs');
const path = require('path');

const SQL_DIR = path.join(__dirname, '..', '..', '..', 'supabase');
/* Every inv-schema-vNN file, in the order they are applied. Files numbered APPLIED_THROUGH or lower are the ones
   production was built from. A higher number is a migration that is written but NOT applied yet: application code
   must keep working without it, so the default stand-in does not know its columns. Only code that is documented to
   need the pending migration (the catalogue importer, stock counts) asks for it with strictDb(seed, { pending: true }).
   Raise APPLIED_THROUGH when the owner applies a pending file.
   Exception, 2026-12-17: the stock documents and purchase order create/edit (lib/stockDocuments.js, lib/purchasing.js)
   call the functions of the pending inv-schema-v13 and do NOT work before it is applied; v13 must be applied before
   that code is deployed. They are tested against a real Postgres with v13 loaded (lib/stockTransactions.db.test.js),
   not against this stand-in, so APPLIED_THROUGH stays at the last file production really has. */
const APPLIED_THROUGH = 11;
const versionOf = file => Number(/^inv-schema-v(\d+)/.exec(file)[1]);
const ALL_INV_FILES = fs.readdirSync(SQL_DIR).filter(f => /^inv-schema-v\d+.*\.sql$/.test(f)).sort();
const INV_FILES = ALL_INV_FILES.filter(f => versionOf(f) <= APPLIED_THROUGH);
const PENDING_FILES = ALL_INV_FILES.filter(f => versionOf(f) > APPLIED_THROUGH);
/* The shared supplier master, owned by QuotePro (the same list apps/accounting/lib/partyMasterTestkit.js uses). */
const QT_SUPPLIER_FILES = ['quotation-schema.sql', 'quotation-schema-v3.sql', 'quotation-schema-v4-single-language.sql', 'quotation-schema-v5-fix.sql', 'quotation-schema-v6-bilingual.sql'];
const NOT_COLUMNS = /^(primary|unique|constraint|check|foreign|exclude|like)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function parseDefault(text) {
  const m = /\bdefault\s+('(?:[^']|'')*'|[a-z_]+\(\)|current_date|true|false|-?\d+(?:\.\d+)?)/i.exec(text);
  if (!m) return undefined;
  const raw = m[1];
  if (raw[0] === "'") return { value: raw.slice(1, -1).replace(/''/g, "'") };
  if (/^(true|false)$/i.test(raw)) return { value: raw.toLowerCase() === 'true' };
  if (/^-?\d/.test(raw)) return { value: Number(raw) };
  return { fn: raw.toLowerCase() };            // gen_random_uuid(), now(), current_date
}

function parseColumn(definition) {
  const m = /^\s*"?([a-z_][a-z0-9_]*)"?\s+([a-z_]+(?:\s*\([^)]*\))?(?:\[\])?)/i.exec(definition + ' ');
  if (!m || NOT_COLUMNS.test(m[1])) return null;
  const rest = definition.slice(m[0].length);
  const references = /\breferences\s+(?:public\.)?([a-z_][a-z0-9_]*)\s*\(\s*([a-z_][a-z0-9_]*)\s*\)(?:\s+on\s+delete\s+(cascade|restrict|set\s+null))?/i.exec(rest);
  const checkIn = /\bcheck\s*\(\s*[a-z_][a-z0-9_]*\s+in\s*\(([^)]*)\)\s*\)/i.exec(rest);
  return {
    name: m[1].toLowerCase(),
    type: m[2].toLowerCase().replace(/\s+/g, ''),
    notNull: /\bnot\s+null\b/i.test(rest) || /\bprimary\s+key\b/i.test(rest),
    unique: /\bunique\b/i.test(rest) || /\bprimary\s+key\b/i.test(rest),
    default: parseDefault(rest),
    references: references ? { table: references[1].toLowerCase(), column: references[2].toLowerCase(), onDelete: (references[3] || 'restrict').toLowerCase().replace(/\s+/g, ' ') } : null,
    checkIn: checkIn ? checkIn[1].split(',').map(v => v.trim().replace(/^'|'$/g, '')) : null,
  };
}

/* { table: { columns: { name: column }, uniques: [[column, ...]] } } after every create table and every later
   "add column" / "drop column" in the given files. */
function parseSchema(files) {
  const tables = {};
  for (const file of files) {
    const sql = fs.readFileSync(path.join(SQL_DIR, file), 'utf8').replace(/--[^\n]*/g, '');
    for (const create of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s*\(/gi)) {
      const name = create[1].toLowerCase();
      let depth = 1;
      let i = create.index + create[0].length;
      const start = i;
      while (depth > 0 && i < sql.length) { if (sql[i] === '(') depth += 1; else if (sql[i] === ')') depth -= 1; i += 1; }
      if (tables[name]) continue;                                   // "if not exists": the first definition stands
      const table = { columns: {}, uniques: [] };
      for (const part of splitTopLevel(sql.slice(start, i - 1))) {
        const unique = /^\s*(?:constraint\s+[a-z_][a-z0-9_]*\s+)?unique\s*\(([^)]*)\)/i.exec(part);
        if (unique) { table.uniques.push(unique[1].split(',').map(c => c.trim().toLowerCase())); continue; }
        const column = parseColumn(part);
        if (column) table.columns[column.name] = column;
      }
      tables[name] = table;
    }
    for (const statement of sql.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?"?([a-z_][a-z0-9_]*)"?\s([^;]*);/gi)) {
      const table = tables[statement[1].toLowerCase()];
      if (!table) continue;
      for (const part of splitTopLevel(statement[2])) {
        const add = /^\s*add\s+column\s+(?:if\s+not\s+exists\s+)?([\s\S]*)$/i.exec(part);
        if (add) { const column = parseColumn(add[1]); if (column && !table.columns[column.name]) table.columns[column.name] = column; continue; }
        const drop = /^\s*drop\s+column\s+(?:if\s+exists\s+)?"?([a-z_][a-z0-9_]*)"?/i.exec(part);
        if (drop) delete table.columns[drop[1].toLowerCase()];
      }
    }
  }
  return tables;
}

const cachedSchema = {};
function inventorySchema(pending = false) {
  const key = pending ? 'pending' : 'applied';
  if (!cachedSchema[key]) {
    const inv = parseSchema(pending ? ALL_INV_FILES : INV_FILES);
    const qt = parseSchema(QT_SUPPLIER_FILES);
    cachedSchema[key] = { ...inv, qt_suppliers: qt.qt_suppliers };
  }
  return cachedSchema[key];
}
function tableColumns(table, pending = false) {
  const t = inventorySchema(pending)[table];
  return t ? Object.keys(t.columns) : null;
}

function likeToRegex(pattern) {
  let out = '';
  for (const ch of pattern) out += ch === '%' || ch === '*' ? '.*' : ch === '_' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${out}$`, 'i');
}
const isNumericType = type => /^(numeric|integer|int|bigint|smallint|real|double)/.test(type);

/* inv_import_preflight() of inv-schema-v12, answered from the parsed migrations: which v12 columns inv_products has and
   whether the unique index is created by a file in the set. */
function preflightAnswer(schema, files) {
  const columns = Object.keys((schema.inv_products || { columns: {} }).columns)
    .filter(c => ['tax_rate', 'tax_method', 'source_system', 'source_record_id', 'source_synced_at', 'source_snapshot'].includes(c)).sort();
  const sourceUniqueIndex = files.some(f => /create\s+unique\s+index\s+if\s+not\s+exists\s+idx_inv_products_source\b/i.test(fs.readFileSync(path.join(SQL_DIR, f), 'utf8')));
  return { columns, source_unique_index: sourceUniqueIndex };
}

/* rpc: only functions a test hands in (`rpc: { name: (args, tables) => data }`) and, with `pending`, the read-only
   inv_import_preflight of v12. Anything else answers as PostgREST does for a function that does not exist. */
function strictDb(seed = {}, { pending = false, rpc: handlers = {} } = {}) {
  const schema = inventorySchema(pending);
  const tables = Object.fromEntries(Object.keys(schema).map(t => [t, []]));
  const writes = [];        // every insert, update and delete that reached a table: { table, op, payload }
  const failures = [];      // queued by failNext()
  let clock = Date.parse('2026-12-01T08:00:00.000Z');
  let serial = 0;
  const now = () => { clock += 1000; return new Date(clock).toISOString().replace('Z', '+00:00'); };
  const uuid = () => `00000000-0000-4000-8000-${String(serial += 1).padStart(12, '0')}`;

  const missing = (table, names) => {
    const bad = names.find(n => !schema[table].columns[n]);
    return bad ? { code: 'PGRST204', message: `Could not find the '${bad}' column of '${table}' in the schema cache` } : null;
  };

  function rowProblem(table, row, self) {
    const def = schema[table];
    for (const column of Object.values(def.columns)) {
      const value = row[column.name];
      if (value == null) {
        if (column.notNull) return { code: '23502', message: `null value in column "${column.name}" of relation "${table}" violates not-null constraint` };
        continue;
      }
      if (column.type === 'uuid' && !UUID_RE.test(String(value))) return { code: '22P02', message: `invalid input syntax for type uuid: "${value}"` };
      if (isNumericType(column.type) && !Number.isFinite(Number(value))) return { code: '22P02', message: `invalid input syntax for type numeric: "${value}"` };
      if (column.checkIn && !column.checkIn.includes(String(value))) return { code: '23514', message: `new row for relation "${table}" violates check constraint "${table}_${column.name}_check"` };
      if (column.references && tables[column.references.table] && !tables[column.references.table].some(r => String(r[column.references.column]) === String(value))) {
        return { code: '23503', message: `insert or update on table "${table}" violates foreign key constraint "${table}_${column.name}_fkey"` };
      }
    }
    const keys = [...Object.values(def.columns).filter(c => c.unique).map(c => [c.name]), ...def.uniques];
    for (const key of keys) {
      if (key.some(c => row[c] == null)) continue;
      if (tables[table].some(other => other !== self && key.every(c => String(other[c]) === String(row[c])))) {
        return { code: '23505', message: `duplicate key value violates unique constraint "${table}_${key.join('_')}_key"` };
      }
    }
    return null;
  }

  function withDefaults(table, payload) {
    const row = {};
    for (const column of Object.values(schema[table].columns)) {
      let value = payload[column.name];
      if (value === undefined) {
        const d = column.default;
        if (!d) value = null;
        else if ('value' in d) value = d.value;
        else if (d.fn === 'gen_random_uuid()') value = uuid();
        else if (d.fn === 'now()') value = now();
        else if (d.fn === 'current_date') value = new Date(clock).toISOString().slice(0, 10);
        else value = null;
      }
      row[column.name] = value != null && isNumericType(column.type) && Number.isFinite(Number(value)) ? Number(value) : value;
    }
    return row;
  }

  for (const [table, rows] of Object.entries(seed)) {
    if (!tables[table]) throw new Error(`seed: unknown table ${table}`);
    for (const payload of rows) {
      const unknown = missing(table, Object.keys(payload));
      if (unknown) throw new Error(`seed: ${unknown.message}`);
      const row = withDefaults(table, payload);
      const problem = rowProblem(table, row, row);
      if (problem) throw new Error(`seed ${table}: ${problem.message}`);
      tables[table].push(row);
    }
  }

  function from(table) {
    const s = { op: 'select', select: null, filters: [], order: [], range: null, limit: null, payload: null, count: false, head: false, error: null };
    if (!tables[table]) s.error = { code: '42P01', message: `relation "public.${table}" does not exist` };
    const check = names => { if (!s.error && tables[table]) s.error = missing(table, names); };
    const cast = (column, value) => {
      const def = tables[table] && schema[table].columns[column];
      if (!s.error && def && value != null && def.type === 'uuid' && !UUID_RE.test(String(value))) s.error = { code: '22P02', message: `invalid input syntax for type uuid: "${value}"` };
    };
    const project = rows => {
      if (!s.select || s.select === '*') return rows.map(r => ({ ...r }));
      const names = s.select.split(',').map(c => c.trim());
      return rows.map(r => Object.fromEntries(names.map(c => [c, r[c]])));
    };
    const compare = (a, b) => (Number.isFinite(Number(a)) && Number.isFinite(Number(b)) && a !== '' && b !== '' ? Number(a) - Number(b) : String(a).localeCompare(String(b), 'en', { sensitivity: 'base' }));

    function run() {
      if (failures.length && failures[0].table === table && (!failures[0].op || failures[0].op === s.op)) return { data: null, error: failures.shift().error, count: null };
      if (s.error) return { data: null, error: s.error, count: null };
      const matched = tables[table].filter(row => s.filters.every(f => f(row)));
      if (s.op === 'insert') {
        const payloads = Array.isArray(s.payload) ? s.payload : [s.payload];
        const created = [];
        for (const payload of payloads) {
          const row = withDefaults(table, payload);
          const problem = rowProblem(table, row, row);
          if (problem) { for (const r of created) tables[table].splice(tables[table].indexOf(r), 1); return { data: null, error: problem, count: null }; }
          tables[table].push(row);
          created.push(row);
        }
        for (const payload of payloads) writes.push({ table, op: 'insert', payload: { ...payload } });
        return { data: s.select ? project(created) : null, error: null, count: null };
      }
      if (s.op === 'update') {
        for (const row of matched) {
          const next = { ...row, ...s.payload };
          const problem = rowProblem(table, next, row);
          if (problem) return { data: null, error: problem, count: null };
        }
        for (const row of matched) {
          for (const [k, v] of Object.entries(s.payload)) row[k] = v != null && isNumericType(schema[table].columns[k].type) ? Number(v) : v;
        }
        if (matched.length) writes.push({ table, op: 'update', payload: { ...s.payload } });
        return { data: s.select ? project(matched) : null, error: null, count: null };
      }
      if (s.op === 'delete') {
        for (const row of matched) {
          for (const [other, def] of Object.entries(schema)) {
            for (const column of Object.values(def.columns)) {
              if (!column.references || column.references.table !== table) continue;
              const children = tables[other].filter(r => r[column.name] != null && String(r[column.name]) === String(row[column.references.column]));
              if (!children.length) continue;
              if (column.references.onDelete === 'cascade') { for (const c of children) tables[other].splice(tables[other].indexOf(c), 1); continue; }
              if (column.references.onDelete === 'set null') { for (const c of children) c[column.name] = null; continue; }
              return { data: null, error: { code: '23503', message: `update or delete on table "${table}" violates foreign key constraint "${other}_${column.name}_fkey" on table "${other}"` }, count: null };
            }
          }
        }
        for (const row of matched) tables[table].splice(tables[table].indexOf(row), 1);
        if (matched.length) writes.push({ table, op: 'delete', payload: null });
        return { data: s.select ? project(matched) : null, error: null, count: null };
      }
      const sorted = [...matched].sort((a, b) => {
        for (const [column, ascending] of s.order) {
          if (a[column] == null && b[column] == null) continue;
          if (a[column] == null) return 1;
          if (b[column] == null) return -1;
          const cmp = compare(a[column], b[column]);
          if (cmp) return ascending ? cmp : -cmp;
        }
        return 0;
      });
      let page = sorted;
      if (s.range) {
        if (s.range[0] > 0 && s.range[0] >= sorted.length) return { data: null, error: { code: 'PGRST103', message: 'Requested range not satisfiable' }, count: null };
        page = page.slice(s.range[0], s.range[1] + 1);
      }
      if (s.limit != null) page = page.slice(0, s.limit);
      return { data: s.head ? null : project(page), error: null, count: s.count ? sorted.length : null };
    }

    const test = (column, value, fn) => { check([column]); cast(column, value); s.filters.push(fn); return b; };
    const b = {
      select(cols = '*', options) {
        if (/[(!:]/.test(cols)) { if (!s.error) s.error = { code: 'TESTKIT', message: `embedded select is not supported by the stand-in: ${cols}` }; return b; }
        s.select = cols;
        if (options && options.count) s.count = true;
        if (options && options.head) s.head = true;
        if (cols !== '*') check(cols.split(',').map(c => c.trim()));
        return b;
      },
      eq(c, v) { return test(c, v, r => r[c] != null && String(r[c]) === String(v)); },
      neq(c, v) { return test(c, v, r => r[c] == null || String(r[c]) !== String(v)); },
      in(c, values) { for (const v of values) cast(c, v); return test(c, null, r => values.some(v => String(r[c]) === String(v))); },
      is(c, v) { return test(c, null, r => (v === null ? r[c] == null : r[c] === v)); },
      not(c, operator, v) {
        if (operator !== 'is' || v !== null) { if (!s.error) s.error = { code: 'TESTKIT', message: 'only not(column, "is", null) is supported by the stand-in' }; return b; }
        return test(c, null, r => r[c] != null);
      },
      gt(c, v) { return test(c, null, r => r[c] != null && compare(r[c], v) > 0); },
      gte(c, v) { return test(c, null, r => r[c] != null && compare(r[c], v) >= 0); },
      lt(c, v) { return test(c, null, r => r[c] != null && compare(r[c], v) < 0); },
      lte(c, v) { return test(c, null, r => r[c] != null && compare(r[c], v) <= 0); },
      ilike(c, pattern) { const re = likeToRegex(pattern); return test(c, null, r => r[c] != null && re.test(String(r[c]))); },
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
      insert(payload) { s.op = 'insert'; s.payload = payload; for (const p of Array.isArray(payload) ? payload : [payload]) check(Object.keys(p)); return b; },
      update(payload) { s.op = 'update'; s.payload = payload; check(Object.keys(payload)); return b; },
      delete() { s.op = 'delete'; return b; },
      single() { const r = run(); if (r.error) return Promise.resolve(r); return Promise.resolve(r.data && r.data.length === 1 ? { data: r.data[0], error: null } : { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } }); },
      maybeSingle() { const r = run(); if (r.error) return Promise.resolve(r); return Promise.resolve(r.data && r.data.length > 1 ? { data: null, error: { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' } } : { data: (r.data && r.data[0]) || null, error: null }); },
      then(resolve, reject) { return Promise.resolve(run()).then(resolve, reject); },
    };
    return b;
  }

  const files = pending ? ALL_INV_FILES : INV_FILES;
  async function rpc(name, args = {}) {
    if (handlers[name]) {
      try { return { data: await handlers[name](args, tables), error: null }; } catch (error) { return { data: null, error: { code: error.code || 'P0001', message: error.message, details: error.details || null } }; }
    }
    if (name === 'inv_import_preflight' && files.some(f => /create\s+or\s+replace\s+function\s+inv_import_preflight\b/i.test(fs.readFileSync(path.join(SQL_DIR, f), 'utf8')))) {
      return { data: preflightAnswer(schema, files), error: null };
    }
    return { data: null, error: { code: 'PGRST202', message: `Could not find the function public.${name} in the schema cache` } };
  }

  return {
    from, rpc, tables, schema, writes, uuid,
    /* The next statement on `table` (optionally only an insert, update, delete or select) fails as the database would. */
    failNext(table, op, error = { code: '57014', message: 'canceling statement due to statement timeout' }) { failures.push({ table, op: op || null, error }); },
  };
}

module.exports = { SQL_DIR, INV_FILES, PENDING_FILES, APPLIED_THROUGH, parseSchema, inventorySchema, tableColumns, strictDb, likeToRegex, UUID_RE };

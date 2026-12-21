'use strict';

/* Settings -> Audit history (read only, administrators only).
   GET ?source=all|document|ledger|voucher|posting|setup|permission &from=YYYY-MM-DD &to=YYYY-MM-DD &q=text &page=1 &pageSize=50
   Merges the module's six append-only audit tables, newest first. */

const { getDb } = require('@/lib/db');
const { json, requireSession } = require('@/lib/http');
const { SOURCES, merge } = require('@/lib/auditLog');

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(v);

export async function GET(req) {
  const { response, session } = await requireSession(req);
  if (response) return response;
  if (session.role !== 'admin') return json({ error: 'Only an administrator can read the audit history.' }, 403);

  const q = new URL(req.url).searchParams;
  const source = q.get('source') || 'all';
  if (source !== 'all' && !SOURCES[source]) return json({ error: 'Unknown audit source.' }, 400);
  const from = q.get('from') || '', to = q.get('to') || '', search = (q.get('q') || '').trim().toLowerCase();
  if ((from && !isDate(from)) || (to && !isDate(to))) return json({ error: 'Dates must be YYYY-MM-DD.' }, 400);
  const page = Math.max(1, parseInt(q.get('page') || '1', 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(q.get('pageSize') || '50', 10) || 50));
  const want = page * pageSize + 1;   // enough rows from each table to fill this page and know whether another exists

  try {
    const sb = getDb();
    const keys = source === 'all' ? Object.keys(SOURCES) : [source];
    const lists = await Promise.all(keys.map(async key => {
      const def = SOURCES[key];
      let query = sb.from(def.table).select('*').order(def.at, { ascending: false }).limit(search ? 2000 : want);
      if (from) query = query.gte(def.at, `${from}T00:00:00Z`);
      if (to) query = query.lte(def.at, `${to}T23:59:59.999Z`);
      const { data, error } = await query;
      /* A table of a module whose migration is not applied yet (42P01 / PGRST205) is an empty source, not a failure. */
      if (error && (error.code === '42P01' || error.code === 'PGRST205')) return { source: key, rows: [] };
      if (error) throw new Error(`${def.table}: ${error.message}`);
      return { source: key, rows: data || [] };
    }));
    let rows = merge(lists);
    if (search) rows = rows.filter(r => `${r.actor} ${r.action} ${r.ref} ${r.detail}`.toLowerCase().includes(search));
    const slice = rows.slice((page - 1) * pageSize, page * pageSize);
    return json({ rows: slice, page, pageSize, has_more: rows.length > page * pageSize,
      sources: Object.fromEntries(Object.entries(SOURCES).map(([k, v]) => [k, { en: v.en, ar: v.ar }])) });
  } catch (error) {
    console.error('[accounting/audit] failed:', error.message);
    return json({ error: 'The audit history could not be loaded.' }, 500);
  }
}

'use strict';

/* Test kit: a small Supabase-style client over PGlite (insert, upsert, update, delete, select with eq / order / range /
   count, rpc to stand-ins), just the calls the stores make, so a store runs against the real migration. */

function pgDb(db, rpcs = {}) {
  const from = table => {
    const st = { cols: '*', where: [], params: [], order: [], range: null, op: 'select', payload: null, conflict: null, count: false, head: false, returning: false };
    const cond = (c, v) => { st.params.push(v); st.where.push(`${c} = $${st.params.length}`); return api; };
    const w = () => (st.where.length ? ` where ${st.where.join(' and ')}` : '');
    const run = async () => {
      try {
        if (st.op === 'select') {
          if (st.count) return { data: null, count: Number((await db.query(`select count(*) n from ${table}${w()}`, st.params)).rows[0].n), error: null };
          const sql = `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb) as rows from (select ${st.cols} from ${table}${w()}`
            + (st.order.length ? ` order by ${st.order.join(', ')}` : '') + (st.range ? ` limit ${st.range[1] - st.range[0] + 1} offset ${st.range[0]}` : '') + ') t';
          return { data: (await db.query(sql, st.params)).rows[0].rows, error: null };
        }
        const rows = Array.isArray(st.payload) ? st.payload : [st.payload];
        if (st.op === 'insert' || st.op === 'upsert') {
          const cols = Object.keys(rows[0]);
          const vals = [];
          const tuples = rows.map(r => `(${cols.map(c => { vals.push(r[c] !== null && typeof r[c] === 'object' ? JSON.stringify(r[c]) : r[c]); return `$${vals.length}`; }).join(', ')})`);
          const on = st.op === 'upsert' ? ` on conflict (${st.conflict}) do update set ${cols.filter(c => !st.conflict.split(',').includes(c)).map(c => `${c} = excluded.${c}`).join(', ')}` : '';
          const res = await db.query(`insert into ${table} (${cols.join(', ')}) values ${tuples.join(', ')}${on} returning *`, vals);
          return { data: res.rows, error: null };
        }
        if (st.op === 'update') {
          const cols = Object.keys(st.payload);
          const params = [...cols.map(c => st.payload[c]), ...st.params];
          const wh = st.where.map(x => x.replace(/\$(\d+)/g, (_, n) => `$${Number(n) + cols.length}`));
          const res = await db.query(`update ${table} set ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}${wh.length ? ` where ${wh.join(' and ')}` : ''} returning *`, params);
          return { data: res.rows, error: null };
        }
        const res = await db.query(`delete from ${table}${w()} returning *`, st.params);
        return { data: res.rows, error: null };
      } catch (error) { return { data: null, error }; }
    };
    const one = async (strict) => { const r = await run(); if (r.error) return r; const first = (r.data || [])[0] || null; return { data: first, error: null }; void strict; };
    const api = {
      select(cols, opts) { if (st.op === 'select') { st.cols = cols || '*'; if (opts && opts.count) { st.count = true; st.head = !!opts.head; } } else st.returning = true; return api; },
      insert(p) { st.op = 'insert'; st.payload = p; return api; },
      upsert(p, o) { st.op = 'upsert'; st.payload = p; st.conflict = o.onConflict; return api; },
      update(p) { st.op = 'update'; st.payload = p; return api; },
      delete() { st.op = 'delete'; return api; },
      eq: (c, v) => cond(c, v),
      gte: (c, v) => { st.params.push(v); st.where.push(c + ' >= $' + st.params.length); return api; },
      lte: (c, v) => { st.params.push(v); st.where.push(c + ' <= $' + st.params.length); return api; },
      in(c, list) { st.where.push(`${c} in (${list.map(v => { st.params.push(v); return `$${st.params.length}`; }).join(', ') || 'null'})`); return api; },
      order(c, o = {}) { st.order.push(`${c} ${o.ascending === false ? 'desc' : 'asc'}`); return api; },
      range(a, z) { st.range = [a, z]; return api; },
      maybeSingle: () => one(false), single: () => one(true),
      then: (resolve, reject) => run().then(r => (st.count ? { data: null, count: r.count, error: r.error } : r)).then(resolve, reject),
    };
    return api;
  };
  return { from, rpc: async (fn, args) => (rpcs[fn] ? rpcs[fn](args) : { data: null, error: new Error(`no rpc ${fn}`) }) };
}

module.exports = { pgDb };

'use strict';

/* Test-only: a stand-in for the Supabase service-role client over a PGlite database, enough for lib/vouchersStore.js
   and the other stores the voucher tests drive. rpc() calls the function with named arguments; from() runs the few
   PostgREST filters those stores use as plain SQL. Errors come back as { error } with the database message, as
   supabase-js gives them. Nothing here touches Supabase. */

function client(db) {
  const ident = name => `"${String(name).trim().replace(/"/g, '')}"`;
  function from(table) {
    const state = { columns: '*', count: false, where: [], params: [], order: [], limit: null, offset: null };
    const add = (sql, value) => { state.params.push(value); state.where.push(sql.replace('?', `$${state.params.length}`)); return q; };
    const q = {
      select(columns = '*', options) { state.columns = columns; state.count = !!(options && options.count); return q; },
      eq: (c, v) => add(`${ident(c)} = ?`, v),
      neq: (c, v) => add(`${ident(c)} <> ?`, v),
      gte: (c, v) => add(`${ident(c)} >= ?`, v),
      lte: (c, v) => add(`${ident(c)} <= ?`, v),
      ilike: (c, v) => add(`${ident(c)} ilike ?`, v),
      is: (c, v) => { state.where.push(`${ident(c)} is ${v === null ? 'null' : v ? 'true' : 'false'}`); return q; },
      in: (c, list) => {
        if (!list.length) { state.where.push('false'); return q; }
        const marks = list.map(v => { state.params.push(v); return `$${state.params.length}`; });
        state.where.push(`${ident(c)}::text in (${marks.map(m => `${m}::text`).join(', ')})`);
        return q;
      },
      order: (c, options) => { state.order.push(`${ident(c)} ${options && options.ascending === false ? 'desc' : 'asc'}`); return q; },
      range: (a, b) => { state.offset = a; state.limit = b - a + 1; return q; },
      limit: count => { state.limit = count; return q; },
      async run() {
        const cols = state.columns.trim() === '*' ? '*' : state.columns.split(',').map(ident).join(', ');
        const where = state.where.length ? ` where ${state.where.join(' and ')}` : '';
        const sql = `select ${cols} from ${ident(table)}${where}${state.order.length ? ` order by ${state.order.join(', ')}` : ''}`
          + `${state.limit !== null ? ` limit ${state.limit}` : ''}${state.offset !== null ? ` offset ${state.offset}` : ''}`;
        try {
          const rows = (await db.query(sql, state.params)).rows;
          const count = state.count ? Number((await db.query(`select count(*)::int c from ${ident(table)}${where}`, state.params)).rows[0].c) : null;
          return { data: rows, error: null, count };
        } catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
      },
      async maybeSingle() { const r = await q.run(); return { ...r, data: r.data ? r.data[0] || null : null }; },
      then(resolve, reject) { return q.run().then(resolve, reject); },
    };
    return q;
  }
  return {
    from,
    rpc: async (fn, args = {}) => {
      const keys = Object.keys(args);
      const values = keys.map(k => args[k]);
      const sql = `select ${fn}(${keys.map((k, i) => `${k} => $${i + 1}${values[i] !== null && typeof values[i] === 'object' ? '::jsonb' : ''}`).join(', ')}) as r`;
      try {
        const rows = (await db.query(sql, values.map(v => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v)))).rows;
        return { data: rows[0].r, error: null };
      } catch (error) { return { data: null, error: { message: error.message, code: error.code } }; }
    },
  };
}

module.exports = { client };

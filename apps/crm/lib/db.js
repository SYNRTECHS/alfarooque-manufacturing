'use strict';

const { createClient } = require('@supabase/supabase-js');

let _client = null;

function getDb() {
  if (_client) return _client;
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    const err = new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not configured.');
    err.code = 'NO_CONFIG';
    throw err;
  }
  _client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    /* Next.js 14 keeps GET fetch() responses in its Data Cache. The central SmartLife sync reads its own latest run
       to apply the authentication cooldown and the freshness window; a cached read returned an older run (verified
       on the isolated stack: after a rejected login the next scheduled run saw an earlier success and logged in
       again). Same fix as apps/accounting/lib/db.js. */
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }) },
  });
  return _client;
}

module.exports = { getDb };

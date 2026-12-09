'use strict';

/* Server-only Supabase client using the SERVICE ROLE key — same pattern
   as the main site's api/_supabaseAdmin.js. Never import from client
   components. This app only ever touches its own isolated tables
   (cars, car_maintenance, car_maintenance_log, car_alerts, car_trips,
   platform_users/otp_codes/sessions) — see supabase/apps-schema.sql. */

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
    /* Next.js 14 keeps GET fetch() responses in its Data Cache, even on force-dynamic routes. Supabase reads are
       fetch() GETs, so a list read right after a post or payment could return the rows from before it (verified on
       the isolated stack: the register returned 8 counted sales while the database had 9). Financial data must
       never be served from that cache. */
    global: { fetch: (input, init) => fetch(input, { ...init, cache: 'no-store' }) },
  });
  return _client;
}

module.exports = { getDb };

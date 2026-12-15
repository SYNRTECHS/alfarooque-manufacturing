'use strict';
/* Stage one committed migration file into public._af_release_staging (service role, RLS) so the Supabase connector can
   execute exactly that text after an md5 check. Reads the file from git (a commit), strips its own begin/commit lines,
   prints only name, md5 and size. Never prints a secret.
   Usage: node scripts/release/stage-migration.js <repo> <commit> <supabase/file.sql> */
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const [, , repo, commit, file] = process.argv;
if (!repo || !commit || !file) throw new Error('usage: node scripts/release/stage-migration.js <repo> <commit> <supabase/file.sql>');
const env = {};
for (const line of fs.readFileSync(path.join(repo, 'apps', 'accounting', '.env.local'), 'utf8').split(/\r?\n/)) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
  if (m) env[m[1]] = m[2].replace(/^['"]|['"]$/g, '').replace(/^﻿/, '').trim();
}
const url = env.SUPABASE_URL || env.NEXT_PUBLIC_SUPABASE_URL;
const key = env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('NO_CONFIG: SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing in apps/accounting/.env.local');
if (!/yvzczhyluzkuhsnfckob/.test(url)) throw new Error('unexpected Supabase project');

let sql = execFileSync('git', ['-C', repo, 'show', `${commit}:${file}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
sql = sql.replace(/\r\n/g, '\n');
const lines = sql.split('\n');
const wrapped = lines.filter(l => /^\s*(begin|commit)\s*;\s*$/i.test(l));
if (wrapped.length !== 2 && wrapped.length !== 0) throw new Error(`expected exactly one begin; and one commit; line, found ${wrapped.length}`);
sql = lines.filter(l => !/^\s*(begin|commit)\s*;\s*$/i.test(l)).join('\n');
const md5 = crypto.createHash('md5').update(sql, 'utf8').digest('hex');
const name = `${path.basename(file, '.sql')}@${commit.slice(0, 7)}`;

(async () => {
  const res = await fetch(`${url.replace(/\/+$/, '')}/rest/v1/_af_release_staging?on_conflict=name`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([{ name, sql }]),
  });
  if (!res.ok) { console.error('staging failed', res.status, (await res.text()).slice(0, 200)); process.exit(1); }
  console.log(JSON.stringify({ name, md5, bytes: Buffer.byteLength(sql, 'utf8') }));
})().catch(e => { console.error(e.message); process.exit(1); });

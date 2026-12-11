'use strict';

/* Server-side scheduled SmartLife refresh: runs the central synchronization with no browser open.
   Called by the platform scheduler (Vercel sends GET with "Authorization: Bearer $CRON_SECRET").
   It is the same job as Refresh / Sync (lib/smartlifeCentralSync.js): one lease lock across every trigger, so a
   manual click during a scheduled run is told "already_running" instead of starting a second sync; a recent
   successful sync is skipped; after SmartLife rejects the login it waits out the authentication cooldown.
   The schedule is the "smartlife-sync" entry in vercel.json (every 30 minutes). The route is public, so the secret check
   below is its only protection: CRON_SECRET is set per project in Vercel and is never logged or returned. */

const crypto = require('crypto');
const { getDb } = require('@/lib/db');
const { json } = require('@/lib/http');
const { runCentralSync } = require('@/lib/smartlifeCentralSync');

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

function authorized(req) {
  const secret = process.env.CRON_SECRET || '';
  const given = req.headers.get('authorization') || '';
  const expected = `Bearer ${secret}`;
  if (!secret || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export async function GET(req) {
  if (!process.env.CRON_SECRET) return json({ error: 'Scheduled synchronization is not configured (CRON_SECRET).' }, 503);
  if (!authorized(req)) return json({ error: 'Unauthorized.' }, 401);
  try {
    const result = await runCentralSync(getDb(), 'smartlife', { triggerType: 'scheduled', actor: null });
    return json(result.body, result.status);
  } catch (error) {
    console.error('[cron/smartlife-sync] failed:', error && error.message);
    return json({ error: 'Scheduled synchronization failed.' }, 500);
  }
}

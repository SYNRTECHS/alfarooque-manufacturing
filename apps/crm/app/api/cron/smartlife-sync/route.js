'use strict';

/* Former server-side scheduled SmartLife refresh. Automatic synchronization ended with the cutover on 2026-12-20,
   and the schedule was removed from vercel.json. The route stays so an old scheduler call gets a clear answer:
   the central synchronization (lib/smartlifeCentralSync.js) is switched off and answers every automatic trigger with
   { skipped: true, reason: 'sync_disabled' } and reads nothing. The route is public, so the secret check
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

'use strict';

/* Server-side processing of the ZATCA submission queue: sends queued documents and failed ones whose wait is over,
   with no browser open. Called by the platform scheduler (Vercel sends GET with "Authorization: Bearer $CRON_SECRET").
   It is the same call as "Send due documents" on Settings → Integrations → ZATCA, so every guard of the store applies:
   nothing is sent without a certificate, a rejection is never retried, and production stays refused unless it was
   deliberately switched on. Production scheduling is NOT configured here: the schedule entry is added to vercel.json
   only at release.
   The answer also carries the expiry state of the device certificates (days left, state), so whoever reads the
   scheduler's output sees a certificate that is about to expire. Dates come from the certificates themselves. */

const crypto = require('crypto');
const { json } = require('@/lib/http');
const { store, failResponse } = require('@/lib/zatcaHttp');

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
  if (!process.env.CRON_SECRET) return json({ error: 'Scheduled ZATCA processing is not configured (CRON_SECRET).' }, 503);
  if (!authorized(req)) return json({ error: 'Unauthorized.' }, 401);
  try {
    const s = store();
    const result = await s.processDue({ limit: 25 });
    const deadlines = await s.deadlines();
    const certificates = await s.certificateMonitor();
    return json({ ...result, deadlines, certificates });
  } catch (error) { return failResponse(error, 'cron queue'); }
}

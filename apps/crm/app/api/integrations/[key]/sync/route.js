'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { runCentralSync } = require('@/lib/smartlifeCentralSync');

/* Refresh / Sync (manual) and the once-per-tab login trigger (background). The synchronization itself, with its
   lock, freshness window and authentication cooldown, is lib/smartlifeCentralSync.js — shared with the
   server-side schedule (app/api/cron/smartlife-sync). */
export async function POST(req, props) {
  const params = await props.params;
  const { response, session } = await requireAction(req, 'add');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  const triggerType = body?.trigger === 'background' ? 'background' : 'manual';
  const result = await runCentralSync(getDb(), params.key, { triggerType, actor: session.sub });
  return json(result.body, result.status);
}

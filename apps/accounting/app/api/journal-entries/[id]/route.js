'use strict';

const { getDb } = require('@/lib/db');
const { json, requireSession, requireDelete , requireAction } = require('@/lib/http');

export async function GET(req, props) {
  const params = await props.params;
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const sb = getDb();
  const { data: entry, error } = await sb.from('acc_journal_entries')
    .select('*, platform_users!acc_journal_entries_created_by_fkey(full_name, email)')
    .eq('id', params.id).maybeSingle();
  if (error) return json({ error: 'Could not load journal entry.' }, 500);
  if (!entry) return json({ error: 'Journal entry not found.' }, 404);

  const { data: lines } = await sb.from('acc_journal_lines')
    .select('*, acc_chart_of_accounts(account_code, name)')
    .eq('entry_id', params.id).order('id');

  return json({ entry, lines: lines || [] });
}

/* Retired writes. A journal entry is written only by the posting functions of the database (acc_post_journal, called
   by a document, a payment, a settlement or their reversal). Editing, voiding or deleting an entry here would change
   what a posted payment did to the ledger without a reversal entry, so the write methods answer 410 in the handler
   itself and do not depend on middleware.js (see lib/retiredApi.js). */
const { retired } = require('@/lib/retiredApi');

export const PATCH = retired;
export const PUT = retired;
export const DELETE = retired;

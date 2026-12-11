'use strict';

const { getDb } = require('@/lib/db');
const { json, requireSession , requireAction } = require('@/lib/http');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;

  const url = new URL(req.url);
  const q = url.searchParams;
  const search = (q.get('search') || '').trim();
  const status = q.get('status') || '';
  const dateFrom = q.get('dateFrom') || '';
  const dateTo = q.get('dateTo') || '';
  const page = Math.max(1, parseInt(q.get('page') || '1', 10));
  const pageSize = Math.min(500, Math.max(1, parseInt(q.get('pageSize') || '25', 10)));

  const sb = getDb();
  let query = sb.from('acc_journal_entries')
    .select('*, platform_users!acc_journal_entries_created_by_fkey(full_name, email)', { count: 'exact' });
  if (status) query = query.eq('status', status);
  if (search) query = query.or(`journal_number.ilike.%${search}%,description.ilike.%${search}%`);
  if (dateFrom) query = query.gte('entry_date', dateFrom);
  if (dateTo) query = query.lte('entry_date', dateTo);
  query = query.order('entry_date', { ascending: false }).range((page - 1) * pageSize, page * pageSize - 1);

  const { data, error, count } = await query;
  if (error) { console.error('[journal-entries] list failed:', error.message); return json({ error: 'Could not load journal entries.' }, 500); }
  return json({ entries: data || [], total: count || 0, page, pageSize });
}

/* Retired writes. A journal entry is written only by the posting functions of the database (acc_post_journal, called
   by a document, a payment, a settlement or their reversal). Editing, voiding or deleting an entry here would change
   what a posted payment did to the ledger without a reversal entry, so the write methods answer 410 in the handler
   itself and do not depend on middleware.js (see lib/retiredApi.js). */
const { retired } = require('@/lib/retiredApi');

export const POST = retired;

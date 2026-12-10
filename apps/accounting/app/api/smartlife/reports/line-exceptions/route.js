'use strict';

/* Imported SmartLife documents whose lines do not add up to their header, with the cause where it can be named
   (supabase/acc-schema-v17-source-exceptions.sql). Read-only: the stored values are SmartLife's own and nothing is
   corrected. Needs View on Financial Reports. */

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');

export async function GET(req) {
  const { response } = await requireAction(req, 'view');
  if (response) return response;
  const { data, error } = await getDb().rpc('acc_source_line_exceptions', {});
  if (error) {
    console.error('[accounting/line-exceptions]', error.message);
    return json({ error: 'The exception report could not be loaded.' }, 500);
  }
  return json(data);
}

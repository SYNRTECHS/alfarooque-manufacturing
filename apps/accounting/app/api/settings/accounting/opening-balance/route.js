'use strict';

/* Settings → Accounting setup → Opening balances. Administrators only.
   GET   ?cutover=YYYY-MM-DD (default: the cutover date that is set)  preview: balance per account of the old ERP as of
         the day before, the account here it maps to, what blocks posting, totals. Nothing is written.
   POST  { action: 'post', cutover_date, expected_total, confirm, rounding_account_id? }
           expected_total is the total of the preview the administrator looked at; confirm is the sentence shown on
           the screen ("POST OPENING <date>"). One journal entry is posted; a repeat returns the same entry.
           rounding_account_id is used only when the balances differ by less than 0.01 (see the migration header).
         { action: 'reverse', reason }  reversing entry; a new opening balance may then be posted. */

const { json } = require('@/lib/http');
const { adminRoute } = require('@/lib/accountingSetupHttp');
const store = require('@/lib/accountingSetupStore');

export const dynamic = 'force-dynamic';

export const GET = adminRoute(async ({ req, sb }) => {
  const cutover = new URL(req.url).searchParams.get('cutover') || undefined;
  const preview = await store.openingPreview(sb, cutover);
  return { ...preview, confirmation_text: preview.cutover_date ? store.confirmationText(preview.cutover_date) : null };
});

export const POST = adminRoute(async ({ sb, actor, body }) => {
  if (body.action === 'post') {
    const result = await store.postOpening(sb, body, actor);
    return json(result, result.replayed ? 200 : 201);
  }
  if (body.action === 'reverse') return store.reverseOpening(sb, body, actor);
  return json({ error: 'Unknown action.' }, 400);
}, { withBody: true });

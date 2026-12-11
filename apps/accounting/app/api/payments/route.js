'use strict';

/* Retired. This route used to list acc_payments and insert a payment row directly: no allocation, no journal entry,
   no number, no audit. Money is recorded through a document's route (acc_record_payment, acc_record_refund,
   acc_apply_credit, acc_record_source_settlement). Every method answers 410 here, in the handler itself, so the answer
   does not depend on middleware.js (see lib/retiredApi.js). */

const { retired } = require('@/lib/retiredApi');

export const dynamic = 'force-dynamic';

export const GET = retired;
export const POST = retired;

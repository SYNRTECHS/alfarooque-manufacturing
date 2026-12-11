'use strict';

/* Retired. This route used to read, edit and delete a row of acc_payments directly. A posted payment or settlement is
   never edited or deleted: it is reversed (acc_reverse_payment) through its document's route, which posts the
   reversal entry and keeps the audit trail. Every method answers 410 here, in the handler itself, so the answer does
   not depend on middleware.js (see lib/retiredApi.js). */

const { retired } = require('@/lib/retiredApi');

export const dynamic = 'force-dynamic';

export const GET = retired;
export const PATCH = retired;
export const PUT = retired;
export const DELETE = retired;

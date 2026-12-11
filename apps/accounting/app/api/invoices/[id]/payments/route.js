'use strict';

const { getDb } = require('@/lib/db');
const { json, requireAction } = require('@/lib/http');
const { recordPayment, errorResponse } = require('@/lib/nativeDocuments');

/* Record a receipt against a posted invoice: { amount, payment_date, account_key: 'cash'|'bank', reference }.
   A retry with the same Idempotency-Key returns the first payment instead of receiving twice. */
export async function POST(req, props) {
  const params = await props.params;
  const { response, session } = await requireAction(req, 'payment');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  try {
    const result = await recordPayment(getDb(), 'invoice', params.id, body, session.sub, req.headers.get('idempotency-key'));
    return json({ payment: result.payment, replayed: !!result.replayed }, result.replayed ? 200 : 201);
  } catch (error) { return errorResponse(json, error); }
}

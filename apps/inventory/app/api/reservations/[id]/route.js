'use strict';

const { getDb } = require('@/lib/db');
const { send, requireAction } = require('@/lib/http');
const { settleReservation } = require('@/lib/stockDocuments');

/* Release (give the hold back) or fulfil (take the reserved stock out). The rules live in lib/stockDocuments.js. */
export async function PATCH(req, { params }) {
  const { response, session } = await requireAction(req, 'edit');
  if (response) return response;
  const body = await req.json().catch(() => ({}));
  return send(await settleReservation(getDb(), session, params.id, body.action));
}

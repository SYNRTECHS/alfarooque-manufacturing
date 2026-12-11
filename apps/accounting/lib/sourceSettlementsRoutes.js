'use strict';

/* Request handlers for settling imported SmartLife documents, shared by the two document routes:
     /api/smartlife/sales-invoices/[id]/settlements                       kind 'invoice'  (module Sales Invoices)
     /api/smartlife/purchases/[id]/settlements                            kind 'bill'     (module Purchase Invoices)
     …/settlements/[paymentId]/reverse
   Each route file only names its kind, so the URL decides the permission module and the handler the action:
   View to read, Record payment to record or reverse. Every answer is JSON, also on failure.
   Rules: lib/sourceSettlements.js and supabase/acc-schema-v19-source-settlements.sql. */

const { getDb } = require('./db');
const { json, requireAction } = require('./http');
const { errorResponse } = require('./nativeDocuments');
const settlements = require('./sourceSettlements');
const { expandActions } = require('../../shared/permissionRegistry');

const actorOf = session => session.sub || session.id || null;
const readBody = async req => { const body = await req.json().catch(() => null); return body && typeof body === 'object' && !Array.isArray(body) ? body : {}; };

function collection(kind) {
  /* GET: open amount, what SmartLife shows as paid, the settlements recorded here with their reversal state, whether
     another may be recorded and why not, and whether this user may record or reverse. */
  async function GET(req, { params }) {
    const { response, authorization } = await requireAction(req, 'view');
    if (response) return response;
    try {
      const sb = getDb();
      const [info, opening] = await Promise.all([settlements.settlementInfo(sb, kind, params.id), settlements.openingBalancePosted(sb)]);
      const mayRecord = !!expandActions(authorization && authorization.permission, !!(authorization && authorization.admin)).payment;
      return json({ ...info, opening_balance_posted: opening, permissions: { record: mayRecord, reverse: mayRecord } });
    } catch (error) { return errorResponse(json, error); }
  }

  /* POST { amount, date, account_key: 'cash'|'bank', reference?, note? } with an Idempotency-Key header.
     201 with the settlement; 200 with replayed:true when the same key already recorded it. */
  async function POST(req, { params }) {
    const { response, session } = await requireAction(req, 'payment');
    if (response) return response;
    try {
      const sb = getDb();
      const result = await settlements.recordSettlement(sb, kind, params.id, await readBody(req), actorOf(session), req.headers.get('idempotency-key'));
      const info = await settlements.settlementInfo(sb, kind, params.id).catch(() => null);
      return json({ payment: result.payment, replayed: result.replayed, settlement: info }, result.replayed ? 200 : 201);
    } catch (error) { return errorResponse(json, error); }
  }

  return { GET, POST };
}

function reversal(kind) {
  /* POST { reason }: reverses one settlement of this document. Reversing it again answers 200 with replayed:true. */
  async function POST(req, { params }) {
    const { response, session } = await requireAction(req, 'payment');
    if (response) return response;
    try {
      const sb = getDb();
      const body = await readBody(req);
      const result = await settlements.reverseSettlement(sb, kind, params.id, params.paymentId, body.reason, actorOf(session));
      const info = await settlements.settlementInfo(sb, kind, params.id).catch(() => null);
      return json({ payment: result.payment, replayed: result.replayed, settlement: info });
    } catch (error) { return errorResponse(json, error); }
  }

  return { POST };
}

module.exports = { collection, reversal };

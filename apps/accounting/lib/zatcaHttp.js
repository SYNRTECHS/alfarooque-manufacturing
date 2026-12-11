'use strict';

/* Shared by the ZATCA routes: the store for this request and one way of turning its errors into JSON.
   Known refusals keep their status, code and safe message; anything else is logged by message only and answered with
   a generic 500. No secret, key or one-time password is ever part of a response or a log line. */

const { getDb } = require('./db');
const { json } = require('./http');
const { zatcaStoreFor, ZatcaStoreError } = require('./zatcaStore');

const store = () => zatcaStoreFor(getDb());

function failResponse(error, tag) {
  if (error instanceof ZatcaStoreError) {
    const body = { error: error.message, code: error.code };
    for (const key of ['fields', 'missing', 'rules', 'reasons', 'field', 'guidance']) if (error[key] !== undefined) body[key] = error[key];
    return json(body, error.status);
  }
  if (error && error.code === 'NO_CONFIG') return json({ error: 'The database is not configured.', code: 'NO_CONFIG' }, 503);
  console.error(`[zatca ${tag}]`, error && error.message);
  return json({ error: 'Could not complete the ZATCA request.' }, 500);
}

const actorOf = session => session?.sub || session?.id || null;
const readBody = async req => { const body = await req.json().catch(() => null); return body && typeof body === 'object' && !Array.isArray(body) ? body : {}; };

module.exports = { store, failResponse, actorOf, readBody };

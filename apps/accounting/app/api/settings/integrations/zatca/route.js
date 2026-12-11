'use strict';

/* Settings → Integrations → ZATCA. Administrators only.
     GET   real status: active environment, each device's onboarding step and certificate, why production is off,
           submission counts and deadlines. Never a key, secret or one-time password.
     PUT   { environment, ...device fields }            save the branch / unit fields of one device
     POST  { action, environment, ... }
             generate_csr        { confirm_reset? }     new key + CSR from Settings and the device fields (no network)
             compliance_csid     { otp }                the Fatoora one-time password -> compliance CSID
             compliance_checks                          sign and send the sample documents
             production_csid                            compliance request id -> production CSID
             switch_environment                         make `environment` the active one
             renewal_start                              new key + CSR for the same device identity (no network)
             renewal_complete    { otp }                the Fatoora one-time password -> the new certificate; the old
                                                        one is retired and the invoice chain continues
             renewal_cancel                             drop a renewal that was started and not finished */
const { json, requireSession } = require('@/lib/http');
const { store, failResponse, actorOf, readBody } = require('@/lib/zatcaHttp');

export const dynamic = 'force-dynamic';

export async function GET(req) {
  const { response } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  try { return json({ zatca: await store().status() }); } catch (e) { return failResponse(e, 'status'); }
}

export async function PUT(req) {
  const { response, session } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const { environment, ...fields } = await readBody(req);
  try { return json({ device: await store().saveDeviceFields(environment, fields, actorOf(session)) }); } catch (e) { return failResponse(e, 'device fields'); }
}

export async function POST(req) {
  const { response, session } = await requireSession(req, { adminOnly: true });
  if (response) return response;
  const body = await readBody(req);
  const actor = actorOf(session);
  try {
    const s = store();
    switch (body.action) {
      case 'generate_csr': return json({ device: await s.generateCsr(body.environment, { confirmReset: body.confirm_reset === true }, actor) });
      case 'compliance_csid': return json({ device: await s.requestComplianceCsid(body.environment, body.otp, actor) });
      case 'compliance_checks': return json(await s.runComplianceChecks(body.environment, actor));
      case 'production_csid': return json({ device: await s.requestProductionCsid(body.environment, actor) });
      case 'switch_environment': return json(await s.switchEnvironment(body.environment, actor));
      case 'renewal_start': return json({ device: await s.startRenewal(body.environment, actor) });
      case 'renewal_complete': return json({ device: await s.completeRenewal(body.environment, body.otp, actor) });
      case 'renewal_cancel': return json({ device: await s.cancelRenewal(body.environment, actor) });
      default: return json({ error: 'Unknown action.', code: 'UNKNOWN_ACTION' }, 400);
    }
  } catch (e) { return failResponse(e, String(body.action || 'action').slice(0, 40)); }
}

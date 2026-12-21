'use strict';

/* Approval workflows: the database calls. Server-only (service-role client). Tables and functions of
   supabase/acc-schema-v43-approvals.sql. A database message never leaves this file. */

const a = require('./approvals');

const { ApprovalError } = a;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REFUSALS = {
  SAME_PERSON: [409, 'The person who prepared a voucher cannot approve it. Ask another approver.'],
  NOT_DRAFT: [409, 'Only a draft voucher can be approved.'], STALE_VERSION: [409, 'The voucher changed. Reload it and approve the current version.'],
  NOT_FOUND: [404, 'This voucher was not found.'], REASON_TOO_LONG: [400, 'The note is too long (500 characters at most).'],
};

function fromDb(error) {
  const text = String((error && error.message) || '');
  const hit = /ACC:([A-Z_]+)/.exec(text);
  if (hit && REFUSALS[hit[1]]) return new ApprovalError(REFUSALS[hit[1]][0], hit[1], REFUSALS[hit[1]][1]);
  if (error && (error.code === '42P01' || error.code === '42883' || error.code === 'PGRST205' || error.code === 'PGRST202' || /does not exist|schema cache|could not find the function/i.test(text))) {
    return new ApprovalError(503, 'APPROVALS_NOT_INSTALLED', 'Approval workflows are not installed in the database yet (migration v43).');
  }
  if (error && error.code === 'NO_CONFIG') return new ApprovalError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/approvals] database error:', text);
  return new ApprovalError(500, 'APPROVAL_FAILED', 'The approval request failed.');
}
const ok = ({ data, error }) => { if (error) throw fromDb(error); return data; };
const audit = (sb, rule, action, actor, detail) =>
  sb.from('acc_approval_audit').insert({ rule_id: rule || null, action, actor: actor || null, detail: detail || {} }).then(x => { if (x.error) throw fromDb(x.error); });

async function listRules(sb) {
  const rows = ok(await sb.from('acc_approval_rules').select('*').order('kind'));
  const byKind = new Map(rows.map(r => [r.kind, r]));
  return a.KINDS.map(([kind, en, ar]) => ({ kind, en, ar, rule: byKind.get(kind) ? { ...byKind.get(kind), min_amount: Number(byKind.get(kind).min_amount) } : null }));
}

async function saveRule(sb, body, actor) {
  const v = a.cleanRule(body);
  const current = ok(await sb.from('acc_approval_rules').select('*').eq('kind', v.kind).maybeSingle());
  let row;
  if (current) row = ok(await sb.from('acc_approval_rules').update({ ...v, updated_by: actor || null, updated_at: new Date().toISOString() }).eq('id', current.id).select('*').single());
  else row = ok(await sb.from('acc_approval_rules').insert({ ...v, updated_by: actor || null }).select('*').single());
  await audit(sb, row.id, current ? 'rule_update' : 'rule_create', actor, v);
  return { ...row, min_amount: Number(row.min_amount) };
}

/* The drafts a rule applies to, with what each still needs. */
async function queue(sb) {
  const rules = ok(await sb.from('acc_approval_rules').select('*').eq('is_active', true));
  const drafts = [];
  for (const r of rules) {
    const rows = ok(await sb.from('acc_vouchers').select('id,kind,voucher_date,amount,party_name,reference,version,created_by').eq('kind', r.kind).eq('status', 'Draft')
      .gte('amount', r.min_amount).order('voucher_date', { ascending: false }).range(0, 199));
    drafts.push(...rows);
  }
  const ids = drafts.map(d => d.id);
  const approvals = ids.length ? ok(await sb.from('acc_journal_approvals').select('voucher_id,approved_version,approved_by,approved_at').in('voucher_id', ids)) : [];
  const rows = a.buildQueue({ rules, drafts, approvals });
  return [...rows, ...(await billQueue(sb, rules))].sort((x, y) => (x.voucher_date < y.voucher_date ? 1 : x.voucher_date > y.voucher_date ? -1 : 0));
}

/* Draft purchase invoices a 'bill' rule applies to (v49); none before the migration. */
async function billQueue(sb, rules) {
  const rule = rules.find(r => r.kind === 'bill');
  if (!rule) return [];
  const res = await sb.from('acc_bills').select('id,bill_date,total_amount,vendor_name,bill_number,version,created_by').eq('status', 'Draft').gte('total_amount', rule.min_amount).order('bill_date', { ascending: false }).range(0, 199);
  if (res.error) { if (fromDb(res.error).code === 'APPROVALS_NOT_INSTALLED') return []; throw fromDb(res.error); }
  const bills = res.data || [];
  const ids = bills.map(x => x.id);
  let approvals = [];
  if (ids.length) {
    const ap = await sb.from('acc_bill_approvals').select('bill_id,approved_version,approved_by,approved_at').in('bill_id', ids);
    if (ap.error) { if (fromDb(ap.error).code !== 'APPROVALS_NOT_INSTALLED') throw fromDb(ap.error); } else approvals = ap.data || [];
  }
  return a.buildQueue({ rules: [rule], drafts: bills.map(x => ({ id: x.id, kind: 'bill', voucher_date: x.bill_date, amount: x.total_amount, party_name: x.vendor_name, reference: x.bill_number, version: x.version, created_by: x.created_by })),
    approvals: approvals.map(x => ({ voucher_id: x.bill_id, approved_version: x.approved_version, approved_by: x.approved_by, approved_at: x.approved_at })) });
}

async function approve(sb, id, version, note, actor, kind = 'voucher') {
  if (!UUID.test(String(id || ''))) throw new ApprovalError(400, 'INVALID_ID', 'Not a valid voucher id.');
  const v = Number(version);
  if (!Number.isInteger(v) || v < 1) throw new ApprovalError(400, 'VERSION_REQUIRED', 'Send the version of the voucher you are approving.');
  const n = String(note || '').trim().slice(0, 500) || null;
  if (kind === 'bill') return ok(await sb.rpc('acc_approve_bill', { p_bill: id, p_expected_version: v, p_note: n, p_actor: actor || null }));
  return ok(await sb.rpc('acc_approve_voucher', { p_voucher: id, p_expected_version: v, p_note: n, p_actor: actor || null }));
}

/* Asked by the bill route before a purchase invoice is posted: null when it may be posted, otherwise the ApprovalError to
   answer with. A database without v49 (no function), or a bill that does not exist, asks nothing: posting answers for itself. */
async function billPostingRefusal(sb, id) {
  const res = await sb.rpc('acc_bill_approval_gate', { p_bill: id });
  if (res.error) {
    const e = fromDb(res.error);
    if (e.code === 'APPROVALS_NOT_INSTALLED' || e.code === 'NOT_FOUND') return null;
    throw e;
  }
  const gate = res.data;
  if (!gate || gate.ok !== false) return null;
  return gate.same_person
    ? new ApprovalError(409, 'APPROVAL_SAME_PERSON', 'The approval was given by the person who prepared this purchase invoice. Another approver must approve it before it can be posted.')
    : new ApprovalError(409, 'APPROVAL_REQUIRED', 'This purchase invoice needs approval before it can be posted. An approver must approve it in Approvals.');
}

module.exports = { listRules, saveRule, queue, approve, billPostingRefusal, fromDb };

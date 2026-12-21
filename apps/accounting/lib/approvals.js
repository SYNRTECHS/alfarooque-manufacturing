'use strict';

/* Approval workflows: the pure part. A rule says: a voucher of this kind at or above this amount must be approved
   before it is posted, and (by default) by someone other than the person who prepared it. The rules are enforced at
   posting (lib/vouchersStore.js asks the database gate first). Nothing here changes a voucher. */

const KINDS = [
  ['receipt', 'Receipt vouchers', 'سندات القبض'], ['payment', 'Payment vouchers', 'سندات الصرف'], ['expense', 'Expense vouchers', 'سندات المصروفات'],
  ['transfer', 'Transfers between cash and bank accounts', 'التحويلات بين الحسابات النقدية والبنكية'], ['journal', 'Manual journal entries', 'قيود اليومية اليدوية'], ['bill', 'Purchase invoices', 'فواتير المشتريات'],
];
const KIND_KEYS = KINDS.map(k => k[0]);

class ApprovalError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const bad = (code, message, status = 400) => new ApprovalError(status, code, message);

function cleanRule(body) {
  const b = body || {};
  const kind = String(b.kind || '').trim();
  if (!KIND_KEYS.includes(kind)) throw bad('INVALID_KIND', 'Choose the kind of voucher the rule applies to.');
  const raw = b.min_amount === '' || b.min_amount === null || b.min_amount === undefined ? 0 : Number(b.min_amount);
  if (!Number.isFinite(raw) || raw < 0 || raw >= 1e12) throw bad('INVALID_AMOUNT', 'The minimum amount is zero or more.');
  return { kind, min_amount: Math.round(raw * 10000) / 10000, require_other_person: b.require_other_person === undefined ? true : !!b.require_other_person,
    is_active: b.is_active === undefined ? true : !!b.is_active };
}

/* What a draft still needs, from the database gate's answer. */
function needOf(gate) {
  if (!gate || !gate.required) return 'none';
  if (gate.ok) return 'approved';
  if (gate.same_person) return 'other_person';
  if (gate.approved && !gate.valid) return 'stale';
  return 'pending';
}

/* One row per draft that a rule applies to, from the rules, the drafts and the approvals read. */
function buildQueue({ rules, drafts, approvals }) {
  const byKind = new Map((rules || []).filter(r => r.is_active).map(r => [r.kind, r]));
  const appr = new Map((approvals || []).map(a => [a.voucher_id, a]));
  const rows = [];
  for (const d of drafts || []) {
    const rule = byKind.get(d.kind);
    if (!rule || Number(d.amount) < Number(rule.min_amount)) continue;
    const a = appr.get(d.id);
    const valid = !!a && Number(a.approved_version) === Number(d.version);
    const same = valid && rule.require_other_person && !!a.approved_by && !!d.created_by && a.approved_by === d.created_by;
    rows.push({ id: d.id, kind: d.kind, voucher_date: d.voucher_date, amount: Number(d.amount), party_name: d.party_name || null, reference: d.reference || null,
      version: Number(d.version), created_by: d.created_by || null, approved_by: a ? a.approved_by : null, approved_at: a ? a.approved_at : null,
      require_other_person: !!rule.require_other_person,
      need: valid ? (same ? 'other_person' : 'approved') : a ? 'stale' : 'pending' });
  }
  rows.sort((x, y) => (x.voucher_date < y.voucher_date ? 1 : x.voucher_date > y.voucher_date ? -1 : 0));
  return rows;
}

module.exports = { KINDS, KIND_KEYS, ApprovalError, cleanRule, needOf, buildQueue };

'use strict';

/* Audit history: one list over the six audit tables the accounting module already writes (documents, ledger, vouchers,
   posting switches, setup, permissions). Pure: turns each table's row into one shape and merges them newest first.
   Nothing is changed or removed; the tables stay append-only. */

const SOURCES = {
  document: { table: 'acc_document_audit', at: 'at', en: 'Documents', ar: 'المستندات' },
  ledger: { table: 'acc_ledger_audit', at: 'at', en: 'Ledger', ar: 'الدفتر' },
  voucher: { table: 'acc_voucher_audit', at: 'at', en: 'Vouchers', ar: 'السندات' },
  posting: { table: 'acc_posting_switch_audit', at: 'at', en: 'Posting switches', ar: 'مفاتيح الترحيل' },
  setup: { table: 'acc_setup_audit', at: 'at', en: 'Accounting setup', ar: 'إعداد المحاسبة' },
  budget: { table: 'acc_budget_audit', at: 'at', en: 'Budgets', ar: 'الموازنات' },
  bank_reconciliation: { table: 'acc_bank_recon_audit', at: 'at', en: 'Bank reconciliation', ar: 'تسوية البنك' },
  permission: { table: 'acc_permission_audit', at: 'created_at', en: 'Permissions', ar: 'الصلاحيات' },
};

const text = v => (v == null ? '' : typeof v === 'string' ? v : JSON.stringify(v));
const clip = (s, n = 600) => (s.length > n ? `${s.slice(0, n)}…` : s);
const join = (...p) => p.filter(x => x !== '' && x != null).join(': ');

/* One row of table `source` -> { source, at, actor, action, ref, detail }. */
function normalize(source, r) {
  switch (source) {
    case 'document': return { source, at: r.at, actor: r.actor || '', action: r.action || '', ref: join(r.doc_type, r.doc_id), detail: clip(text(r.detail)) };
    case 'ledger': return { source, at: r.at, actor: r.actor || '', action: r.action || '', ref: join(r.area, r.ref), detail: clip([r.reason, text(r.detail)].filter(Boolean).join(' — ')) };
    case 'voucher': return { source, at: r.at, actor: r.actor || '', action: r.action || '', ref: join(r.kind, r.voucher_id), detail: clip(text(r.detail)) };
    case 'posting': return { source, at: r.at, actor: r.actor || '', action: `${r.enabled ? 'enabled' : 'disabled'} ${r.switch_name || ''}`.trim(), ref: r.switch_name || '', detail: clip(text(r.reason)) };
    case 'setup': return { source, at: r.at, actor: r.actor || '', action: r.action || '', ref: join(r.area, r.ref), detail: clip(text(r.detail)) };
    case 'budget': return { source, at: r.at, actor: r.actor || '', action: r.action || '', ref: r.budget_id || '', detail: clip(text(r.detail)) };
    case 'bank_reconciliation': return { source, at: r.at, actor: r.actor || '', action: r.action || '', ref: r.reconciliation_id || '', detail: clip(text(r.detail)) };
    case 'permission': return { source, at: r.created_at, actor: r.actor_email || r.actor_user_id || '', action: 'permission change', ref: join(r.module_id, r.target_user_id), detail: clip(`${text(r.before_value)} → ${text(r.after_value)}`) };
    default: throw new Error(`Unknown audit source: ${source}`);
  }
}

/* Newest first across sources; ties keep the source order so the result is stable. */
function merge(lists) {
  return lists.flatMap(({ source, rows }) => rows.map(r => normalize(source, r)))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

module.exports = { SOURCES, normalize, merge };

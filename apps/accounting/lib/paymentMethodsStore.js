'use strict';

/* Payment methods: the database calls. Server-only (service-role client). Tables of
   supabase/acc-schema-v41-payment-methods.sql. A database message never leaves this file. */

const m = require('./paymentMethods');

const { MethodError } = m;

function fromDb(error) {
  const text = String((error && error.message) || '');
  if (error && error.code === '23505') {
    if (/_name_idx/.test(text)) return new MethodError(409, 'DUPLICATE_NAME', 'A payment method with this name already exists.');
    if (/_default_idx/.test(text)) return new MethodError(409, 'DEFAULT_CONFLICT', 'Another method is the default. Try again.');
    return new MethodError(409, 'DUPLICATE', 'This payment method already exists.');
  }
  if (error && error.code === '23503') return new MethodError(400, 'INVALID_ACCOUNT', 'That cash or bank account does not exist.');
  if (error && (error.code === '42P01' || error.code === 'PGRST205' || /does not exist|schema cache/i.test(text))) {
    return new MethodError(503, 'METHODS_NOT_INSTALLED', 'Payment methods are not installed in the database yet (migration v41).');
  }
  if (error && error.code === 'NO_CONFIG') return new MethodError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/payment-methods] database error:', text);
  return new MethodError(500, 'METHOD_FAILED', 'The payment method could not be saved or loaded.');
}
const ok = ({ data, error }) => { if (error) throw fromDb(error); return data; };
const audit = (sb, id, action, actor, detail) =>
  sb.from('acc_payment_method_audit').insert({ method_id: id, action, actor: actor || null, detail: detail || {} }).then(x => { if (x.error) throw fromDb(x.error); });

/* The cash / bank accounts of this application a method may be linked to, with their ledger account number. */
async function moneyAccounts(sb) {
  const rows = ok(await sb.from('acc_money_accounts').select('id,kind,name,name_ar,account_id,is_active').order('name'));
  const ids = [...new Set(rows.map(r => r.account_id).filter(Boolean))];
  const chart = ids.length ? ok(await sb.from('acc_chart_of_accounts').select('id,account_code').in('id', ids)) : [];
  const code = new Map(chart.map(c => [c.id, c.account_code]));
  return rows.map(r => ({ id: r.id, kind: r.kind, name: r.name, name_ar: r.name_ar, is_active: r.is_active !== false, account_code: code.get(r.account_id) || null }));
}

async function list(sb) {
  const methods = ok(await sb.from('acc_payment_methods').select('*').order('sort_order').order('name'));
  const accounts = await moneyAccounts(sb);
  const byId = new Map(accounts.map(a => [a.id, a]));
  return {
    methods: methods.map(x => ({ ...x, commission_pct: Number(x.commission_pct), money_account: x.money_account_id ? byId.get(x.money_account_id) || null : null,
      linked: !!x.money_account_id })),
    money_accounts: accounts.filter(a => a.is_active),
    unlinked: methods.filter(x => x.is_active && !x.money_account_id).length,
  };
}

async function one(sb, id) {
  const row = ok(await sb.from('acc_payment_methods').select('*').eq('id', id).maybeSingle());
  if (!row) throw new MethodError(404, 'METHOD_NOT_FOUND', 'This payment method was not found.');
  return row;
}

/* Linking to a money account sets the ledger account number from it, so the two can never disagree. */
async function applyLink(sb, patch) {
  if (patch.money_account_id === undefined) return patch;
  if (patch.money_account_id === null) return patch;
  const acc = (await moneyAccounts(sb)).find(a => a.id === patch.money_account_id);
  if (!acc) throw new MethodError(400, 'INVALID_ACCOUNT', 'That cash or bank account does not exist.');
  if (!acc.is_active) throw new MethodError(400, 'ACCOUNT_INACTIVE', 'That cash or bank account is inactive.');
  return { ...patch, ledger_account_code: acc.account_code };
}

async function clearDefault(sb, exceptId) {
  const rows = ok(await sb.from('acc_payment_methods').select('id').eq('is_default', true));
  for (const r of rows) if (r.id !== exceptId) ok(await sb.from('acc_payment_methods').update({ is_default: false, updated_at: new Date().toISOString() }).eq('id', r.id));
}

async function create(sb, body, actor) {
  const v = await applyLink(sb, m.cleanMethod(body));
  if (v.is_default) await clearDefault(sb, null);
  const row = ok(await sb.from('acc_payment_methods').insert({ ...v, created_by: actor || null }).select('*').single());
  await audit(sb, row.id, 'create', actor, { name: row.name, method_type: row.method_type });
  return row;
}

async function update(sb, id, body, actor) {
  const current = await one(sb, id);
  const v = await applyLink(sb, m.cleanMethod(body, { partial: true }));
  if (v.is_default && (v.is_active === false || (v.is_active === undefined && !current.is_active))) throw new MethodError(400, 'DEFAULT_INACTIVE', 'An inactive method cannot be the default.');
  if (v.is_active === false) v.is_default = false;
  if (!Object.keys(v).length) throw new MethodError(400, 'NOTHING_TO_CHANGE', 'Nothing to change.');
  if (v.is_default) await clearDefault(sb, id);
  const row = ok(await sb.from('acc_payment_methods').update({ ...v, updated_at: new Date().toISOString() }).eq('id', id).select('*').single());
  await audit(sb, id, 'update', actor, v);
  return row;
}

module.exports = { list, create, update, fromDb };

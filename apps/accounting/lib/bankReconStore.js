'use strict';

/* Bank reconciliation: the database calls. Server-only (takes the service-role client from lib/db.js). Tables and the
   read-only function of supabase/acc-schema-v39-bank-reconciliation.sql. A database message never leaves this file.
   Amounts of ticked lines are always taken from the ledger here, never from the request. */

const r = require('./bankRecon');

const { ReconError } = r;

function fromDb(error) {
  const text = String((error && error.message) || '');
  const hit = /ACC:([A-Z_]+)/.exec(text);
  if (hit && hit[1] === 'RECONCILIATION_LOCKED') return new ReconError(409, 'RECONCILIATION_LOCKED', 'A completed reconciliation cannot change. Reopen the latest one first.');
  if (hit && hit[1] === 'ACCOUNT_REQUIRED') return new ReconError(400, 'ACCOUNT_REQUIRED', 'Choose the bank or cash account to reconcile.');
  if (hit && hit[1] === 'INVALID_DATE') return new ReconError(400, 'INVALID_DATE', 'The date is not valid.');
  if (error && error.code === '23505') {
    if (/one_open/.test(text)) return new ReconError(409, 'ALREADY_OPEN', 'This account already has an open reconciliation. Complete or delete it first.');
    return new ReconError(409, 'LINE_ALREADY_CLEARED', 'One of these lines is already cleared in another reconciliation.');
  }
  if (error && (error.code === '42P01' || error.code === '42883' || error.code === 'PGRST205' || error.code === 'PGRST202' || /does not exist|schema cache|could not find the function/i.test(text))) {
    return new ReconError(503, 'RECON_NOT_INSTALLED', 'Bank reconciliation is not installed in the database yet (migration v39).');
  }
  if (error && error.code === 'NO_CONFIG') return new ReconError(503, 'NO_CONFIG', 'The database connection is not configured.');
  console.error('[accounting/bank-reconciliation] database error:', text);
  return new ReconError(500, 'RECON_FAILED', 'The reconciliation could not be saved or loaded.');
}
const ok = ({ data, error }) => { if (error) throw fromDb(error); return data; };
const audit = (sb, id, action, actor, detail) =>
  sb.from('acc_bank_recon_audit').insert({ reconciliation_id: id, action, actor: actor || null, detail: detail || {} }).then(x => { if (x.error) throw fromDb(x.error); });

async function one(sb, id) {
  const row = ok(await sb.from('acc_bank_reconciliations').select('*').eq('id', id).maybeSingle());
  if (!row) throw new ReconError(404, 'RECON_NOT_FOUND', 'This reconciliation was not found.');
  return row;
}

async function candidates(sb, account, to, id) {
  const res = await sb.rpc('acc_recon_candidate_lines', { p_account: account, p_to: to, p_recon: id || null });
  return ok(res);
}

async function ticksOf(sb, id) {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const page = ok(await sb.from('acc_bank_reconciliation_lines').select('src,entry_key,line_key,amount').eq('reconciliation_id', id).order('created_at').range(from, from + 999));
    out.push(...page);
    if (page.length < 1000) break;
  }
  return out;
}

async function list(sb, { account } = {}) {
  let q = sb.from('acc_bank_reconciliations').select('*').order('statement_date', { ascending: false });
  if (account) q = q.eq('account_code', account);
  const rows = ok(await q);
  const counts = await Promise.all(rows.map(async x => {
    const { count, error } = await sb.from('acc_bank_reconciliation_lines').select('id', { count: 'exact', head: true }).eq('reconciliation_id', x.id);
    if (error) throw fromDb(error);
    return count || 0;
  }));
  return { reconciliations: rows.map((x, i) => ({ ...x, tick_count: counts[i] })) };
}

/* The reconciliation, the lines it may tick (with which are ticked) and its figures. */
async function get(sb, id) {
  const rec = await one(sb, id);
  const cand = await candidates(sb, rec.account_code, rec.statement_date, id);
  const ticks = await ticksOf(sb, id);
  const ticked = new Set(ticks.map(t => r.lineId(t)));
  const lines = (cand.rows || []).map(l => ({ ...l, debit: Number(l.debit) || 0, credit: Number(l.credit) || 0, ticked: ticked.has(r.lineId(l)) }));
  const summary = r.summarize({ opening_balance: rec.opening_balance, statement_balance: rec.statement_balance, lines, ticked });
  /* A ticked line that is no longer a candidate (dated after a moved statement date, or changed in the ledger) is stale. */
  const present = new Set(lines.map(r.lineId));
  const stale = ticks.filter(t => !present.has(r.lineId(t))).length;
  return { reconciliation: rec, lines, summary, book_balance: Number(cand.book_balance) || 0, truncated: !!cand.truncated, stale_ticks: stale };
}

async function create(sb, body, actor) {
  const v = r.cleanReconciliation(body);
  const prev = ok(await sb.from('acc_bank_reconciliations').select('statement_balance,statement_date').eq('account_code', v.account_code).eq('status', 'completed')
    .order('statement_date', { ascending: false }).range(0, 0));
  if (prev[0] && v.statement_date <= prev[0].statement_date) throw new ReconError(409, 'DATE_NOT_AFTER_PREVIOUS', `The statement date must be after the previous completed reconciliation (${prev[0].statement_date}).`);
  const opening = prev[0] ? Number(prev[0].statement_balance) : (v.opening_balance === undefined ? 0 : v.opening_balance);
  const row = ok(await sb.from('acc_bank_reconciliations').insert({ account_code: v.account_code, statement_date: v.statement_date, statement_balance: v.statement_balance,
    opening_balance: opening, notes: v.notes || null, created_by: actor || null }).select('*').single());
  await audit(sb, row.id, 'create', actor, { account_code: v.account_code, statement_date: v.statement_date, statement_balance: v.statement_balance, opening_balance: opening });
  return row;
}

async function update(sb, id, body, actor) {
  const rec = await one(sb, id);
  if (rec.status !== 'open') throw new ReconError(409, 'RECONCILIATION_LOCKED', 'A completed reconciliation cannot change. Reopen the latest one first.');
  const v = r.cleanReconciliation(body, { partial: true });
  delete v.account_code;
  const patch = { updated_at: new Date().toISOString() };
  for (const k of ['statement_date', 'statement_balance', 'notes']) if (v[k] !== undefined) patch[k] = v[k];
  /* the opening balance is fixed by the previous reconciliation; only the very first one may set it */
  if (v.opening_balance !== undefined) {
    const prev = ok(await sb.from('acc_bank_reconciliations').select('id').eq('account_code', rec.account_code).eq('status', 'completed').range(0, 0));
    if (!prev[0]) patch.opening_balance = v.opening_balance;
  }
  const row = ok(await sb.from('acc_bank_reconciliations').update(patch).eq('id', id).select('*').single());
  await audit(sb, id, 'update', actor, { statement_date: row.statement_date, statement_balance: row.statement_balance, opening_balance: row.opening_balance });
  return row;
}

/* add / remove ticks. The amount of every added line is read from the ledger. */
async function setTicks(sb, id, body, actor) {
  const rec = await one(sb, id);
  if (rec.status !== 'open') throw new ReconError(409, 'RECONCILIATION_LOCKED', 'A completed reconciliation cannot change. Reopen the latest one first.');
  const add = r.cleanTicks((body && body.add) || []);
  const remove = r.cleanTicks((body && body.remove) || []);
  if (add.length) {
    const cand = await candidates(sb, rec.account_code, rec.statement_date, id);
    const byId = new Map((cand.rows || []).map(l => [r.lineId(l), l]));
    const rows = add.map(t => {
      const line = byId.get(r.lineId(t));
      if (!line) throw new ReconError(409, 'LINE_NOT_AVAILABLE', 'A line is not in this account up to the statement date, or is already cleared elsewhere.');
      return { reconciliation_id: id, src: t.src, entry_key: t.entry_key, line_key: t.line_key, amount: r.net(line) };
    });
    for (let i = 0; i < rows.length; i += 500) {
      ok(await sb.from('acc_bank_reconciliation_lines').upsert(rows.slice(i, i + 500), { onConflict: 'src,entry_key,line_key' }));
    }
  }
  for (const t of remove) ok(await sb.from('acc_bank_reconciliation_lines').delete().eq('reconciliation_id', id).eq('src', t.src).eq('entry_key', t.entry_key).eq('line_key', t.line_key));
  await sb.from('acc_bank_reconciliations').update({ updated_at: new Date().toISOString() }).eq('id', id);
  await audit(sb, id, 'ticks', actor, { added: add.length, removed: remove.length });
  return { added: add.length, removed: remove.length };
}

/* Completed only when the figures match and every tick still agrees with the ledger. */
async function complete(sb, id, actor) {
  const data = await get(sb, id);
  const rec = data.reconciliation;
  if (rec.status !== 'open') throw new ReconError(409, 'RECONCILIATION_LOCKED', 'This reconciliation is already completed.');
  if (data.stale_ticks) throw new ReconError(409, 'TICK_STALE', 'A ticked line is no longer in this account up to the statement date. Remove it and tick again.');
  const ticks = await ticksOf(sb, id);
  const byId = new Map(data.lines.map(l => [r.lineId(l), l]));
  for (const t of ticks) if (Math.abs(r.net(byId.get(r.lineId(t))) - Number(t.amount)) > 0.00005) throw new ReconError(409, 'TICK_STALE', 'The ledger changed under a ticked line. Remove it and tick again.');
  if (!ticks.length) throw new ReconError(409, 'NOTHING_TICKED', 'Tick the lines the statement shows before completing.');
  if (!data.summary.balanced) throw new ReconError(409, 'NOT_BALANCED', `The statement balance differs from the cleared balance by ${data.summary.difference}. Tick the missing lines or correct the statement balance.`);
  const row = ok(await sb.from('acc_bank_reconciliations').update({ status: 'completed', completed_by: actor || null, completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', id).eq('status', 'open').select('*').maybeSingle());
  if (!row) throw new ReconError(409, 'CONFLICT', 'The reconciliation changed meanwhile. Reload and try again.');
  await audit(sb, id, 'complete', actor, { lines: ticks.length, difference: data.summary.difference });
  return row;
}

/* Only the latest completed reconciliation of an account can be reopened (the opening balance of the next one rests on it), with a reason. */
async function reopen(sb, id, actor, reason) {
  const rec = await one(sb, id);
  if (rec.status !== 'completed') throw new ReconError(409, 'INVALID_TRANSITION', 'Only a completed reconciliation can be reopened.');
  const why = String(reason || '').trim();
  if (!why) throw new ReconError(400, 'REASON_REQUIRED', 'Give a reason to reopen a completed reconciliation.');
  const newer = ok(await sb.from('acc_bank_reconciliations').select('id,statement_date').eq('account_code', rec.account_code).order('statement_date', { ascending: false }).range(0, 0));
  if (newer[0] && newer[0].id !== id) throw new ReconError(409, 'NOT_LATEST', 'Only the latest reconciliation of this account can be reopened.');
  const row = ok(await sb.from('acc_bank_reconciliations').update({ status: 'open', completed_by: null, completed_at: null, updated_at: new Date().toISOString() }).eq('id', id).eq('status', 'completed').select('*').maybeSingle());
  if (!row) throw new ReconError(409, 'CONFLICT', 'The reconciliation changed meanwhile. Reload and try again.');
  await audit(sb, id, 'reopen', actor, { reason: why });
  return row;
}

async function remove(sb, id, actor) {
  const rec = await one(sb, id);
  if (rec.status !== 'open') throw new ReconError(409, 'RECONCILIATION_LOCKED', 'Only an open reconciliation can be deleted.');
  ok(await sb.from('acc_bank_reconciliations').delete().eq('id', id));
  await audit(sb, id, 'delete', actor, { account_code: rec.account_code, statement_date: rec.statement_date });
}

module.exports = { list, get, create, update, setTicks, complete, reopen, remove, fromDb };

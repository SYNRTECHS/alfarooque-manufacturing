'use strict';

/* Database side of receipt and payment vouchers and of the cash and bank accounts they use
   (supabase/acc-schema-v25-vouchers-journals.sql). Server-only: takes the service-role client.

   Every change is one call of a v25 function (acc_save_voucher, acc_post_voucher, acc_reverse_voucher,
   acc_allocate_voucher, acc_delete_draft_voucher, acc_voucher_attachment_add / _delete, acc_save_money_account): atomic,
   version-checked, idempotent and audited by the database. Nothing here writes a table directly. Reads use the
   register view, the read-only functions (acc_voucher_doc, acc_voucher_blockers, acc_voucher_open_documents,
   acc_money_account_balances, acc_voucher_attachment_content) and plain selects.

   Every call names the voucher's kind; the functions answer ACC:NOT_FOUND for a voucher of another kind, and the reads
   here do the same, so the permission of one module never reaches the other's vouchers. */

const rules = require('./vouchers');
const attachmentRules = require('./attachments');
const { allocationLine, nativeTarget, sourceTarget } = require('./paymentVoucher');
const { amountInWords } = require('./amountInWords');
const { amountInWordsAr } = require('./amountInWordsAr');
const { today } = require('./bookReportsStore');
const { VoucherError, fail, kindConfig, UUID } = rules;

function fromDatabase(error, what) {
  const mapped = rules.mapDatabaseError(error);
  if (mapped) return mapped;
  console.error(`[accounting/vouchers] ${what} failed:`, error && error.message);
  return fail('SERVER_ERROR');
}

async function rpc(sb, fn, args) {
  const { data, error } = await sb.rpc(fn, args);
  if (error) throw fromDatabase(error, fn);
  return data;
}

async function select(query, what) {
  const { data, error, count } = await query;
  if (error) throw fromDatabase(error, what);
  return { rows: data || [], count };
}

const actorOf = session => {
  const id = session && (session.sub || session.id);
  return id && UUID.test(String(id)) ? String(id) : null;
};
const idOf = id => {
  if (!UUID.test(String(id || ''))) throw fail('INVALID_ID');
  return String(id);
};

/* A voucher document of exactly this kind, or NOT_FOUND. */
async function document(sb, kind, id) {
  const doc = await rpc(sb, 'acc_voucher_doc', { p_id: idOf(id) });
  if (!doc || !doc.voucher || doc.voucher.kind !== kind) throw fail('NOT_FOUND');
  return doc;
}

/* ------------------------------------------------------------------ capabilities */

async function capabilities(sb) {
  const settings = await select(sb.from('acc_settings').select('native_voucher_posting_enabled,cutover_date').order('id').limit(1), 'settings');
  const keys = await select(sb.from('acc_posting_accounts').select('key'), 'posting accounts');
  return rules.capabilitiesFrom(settings.rows[0] || null, keys.rows.map(r => r.key));
}

/* ------------------------------------------------------------------ list */

const LIST_COLUMNS = 'id,kind,counterpart,status,voucher_number,voucher_date,amount,currency,money_account_id,money_account_name,money_account_name_ar,'
  + 'money_account_kind,to_money_account_name,to_money_account_name_ar,party_type,party_name,reference,journal_number,reversal_journal_number,allocated,unallocated,line_count,version,created_at,posted_at,reversed_at,reversal_reason';

function filtered(sb, kind, filters, columns, count) {
  let query = sb.from('acc_voucher_register').select(columns, count ? { count: 'exact' } : undefined).eq('kind', kind);
  if (filters.status) query = query.eq('status', filters.status);
  if (filters.from) query = query.gte('voucher_date', filters.from);
  if (filters.to) query = query.lte('voucher_date', filters.to);
  if (filters.q) query = query.ilike('search_text', `%${filters.q.toLowerCase().replace(/[%_\\]/g, m => '\\' + m)}%`);
  return query.order('voucher_date', { ascending: false }).order('created_at', { ascending: false });
}

async function listVouchers(sb, kind, searchParams) {
  kindConfig(kind);
  const filters = rules.listFilters(searchParams);
  const start = (filters.page - 1) * filters.pageSize;
  const { rows, count } = await select(filtered(sb, kind, filters, LIST_COLUMNS, true).range(start, start + filters.pageSize - 1), 'voucher list');
  return { vouchers: await withMethodNames(sb, rows), total: Number(count) || 0, page: filters.page, pageSize: filters.pageSize, filters };
}

/* Every row the filters select, for the Excel file (at most 20 000). */
async function exportVouchers(sb, kind, searchParams) {
  kindConfig(kind);
  const filters = rules.listFilters(searchParams);
  const all = [];
  for (let page = 0; page < 20; page += 1) {
    const { rows } = await select(filtered(sb, kind, filters, LIST_COLUMNS, false).range(page * 1000, page * 1000 + 999), 'voucher export');
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  return { vouchers: await withMethodNames(sb, all), filters };
}

/* ------------------------------------------------------------------ one voucher */

/* Number, date, total and open balance of the documents a voucher's allocation lines name, as the register shows them.
   Only a label for the screen: a lookup that fails leaves the lines as they are. */
async function withDocuments(sb, kind, lines) {
  const allocations = (lines || []).filter(l => l.line_type === 'allocation');
  if (!allocations.length) return lines || [];
  const keyOf = l => (l.source_external_id ? `smartlife:${l.source_external_id}` : `native:${l.invoice_id || l.bill_id}`);
  const { data, error } = await sb.from('acc_document_register').select('doc_key,source,native_id,number,doc_date,total_amount,balance_amount,status')
    .eq('doc_type', kindConfig(kind).partyType === 'customer' ? 'sale' : 'purchase').in('doc_key', [...new Set(allocations.map(keyOf))]);
  if (error) { console.error('[accounting/vouchers] document labels:', error.message); return lines; }
  const byKey = new Map((data || []).map(r => [r.doc_key, r]));
  return lines.map(l => {
    if (l.line_type !== 'allocation') return l;
    const r = byKey.get(keyOf(l));
    if (!r) return { ...l, document: null };
    const href = r.source === 'native' ? `/${l.invoice_id ? 'invoices' : 'bills'}/${r.native_id}` : null;
    return { ...l, document: { number: r.number || null, date: r.doc_date || null, total: r.total_amount, balance: r.balance_amount, status: r.status || null, source: r.source, href } };
  });
}

/* The document, and for a draft the reasons posting would be refused today (acc_voucher_blockers). */
/* allowControl: the caller holds Manage on Journal Entries, so a manual journal may post to the accounts mapped to
   output VAT, input VAT and inventory. Never for any other kind. */
const controlFor = (kind, allowControl) => kindConfig(kind).shape === 'journal' && allowControl === true;

async function getVoucher(sb, kind, id, { allowControl = false } = {}) {
  const doc = await document(sb, kind, id);
  let blockers = null;
  if (doc.voucher.status === 'Draft') {
    const answer = await rpc(sb, 'acc_voucher_blockers', { p_id: doc.voucher.id, p_allow_control: controlFor(kind, allowControl) });
    blockers = answer && Array.isArray(answer.blockers) ? answer.blockers : [];
  }
  return { ...doc, lines: await withDocuments(sb, kind, doc.lines), blockers, payment_method: await paymentMethodOf(sb, doc.voucher.id) };
}

/* A change of a voucher names the version it was made against; without one it is refused before the database. */
function requiredVersion(value) {
  const version = rules.versionOf(value);
  if (version === null) throw fail('VERSION_REQUIRED');
  return version;
}

async function saveDraft(sb, kind, body, actor, { id, headerKey } = {}) {
  const payload = rules.cleanPayload(kind, body);
  if (id) {
    payload.id = idOf(id);
    payload.expected_version = requiredVersion(body && body.expected_version);
  } else {
    /* A create without a request key could not be told apart from its own retry: refused, never sent. */
    const key = rules.requestKey(headerKey, body);
    if (!key) throw fail('IDEMPOTENCY_KEY_REQUIRED');
    payload.idempotency_key = key;
  }
  /* A payment method is checked before anything is saved, so a refused choice never leaves a half-saved voucher. */
  const wanted = paymentMethodWanted(body);
  if (wanted) await assertMethodFits(sb, wanted, payload.money_account_id);
  const doc = await rpc(sb, 'acc_save_voucher', { p_payload: payload, p_actor: actor || null });
  if (!doc || !doc.voucher || doc.voucher.kind !== kind) throw fail('NOT_FOUND');
  return { ...doc, payment_method: await syncPaymentMethod(sb, doc.voucher, wanted, body, actor) };
}

/* The print template settings a voucher print reads (v50): only these three. */
const pick = t => ({ footer_en: t.voucher_footer_en || null, footer_ar: t.voucher_footer_ar || null, show_payment_method: t.voucher_show_payment_method !== false });

/* ------------------------------------------------------------------ payment method of a voucher (v47) */

/* undefined: the request says nothing about it; null: clear it; an id: set it. */
function paymentMethodWanted(body) {
  if (!body || body.payment_method_id === undefined) return undefined;
  if (body.payment_method_id === null || body.payment_method_id === '') return null;
  if (!UUID.test(String(body.payment_method_id))) throw fail('INVALID_INPUT');
  return String(body.payment_method_id);
}

async function assertMethodFits(sb, methodId, moneyAccountId) {
  const { data, error } = await sb.from('acc_payment_methods').select('id,is_active,money_account_id').eq('id', methodId).maybeSingle();
  if (error) { if (/does not exist|schema cache/i.test(String(error.message))) return; throw fromDatabase(error, 'payment method'); }
  if (!data) throw fail('METHOD_NOT_FOUND');
  if (!data.is_active) throw fail('METHOD_INACTIVE');
  if (!data.money_account_id || data.money_account_id !== moneyAccountId) throw fail('METHOD_ACCOUNT_MISMATCH');
}

/* The method the voucher carries, as {id, name, name_ar, type}, or null. Never fails a voucher: a database without v47
   simply has none. */
async function paymentMethodOf(sb, voucherId) {
  try {
    const { data, error } = await sb.from('acc_voucher_payment_methods').select('payment_method_id,method_name,method_name_ar,method_type').eq('voucher_id', voucherId).maybeSingle();
    if (error || !data) return null;
    return { id: data.payment_method_id, name: data.method_name, name_ar: data.method_name_ar, type: data.method_type };
  } catch (_) { return null; }
}

/* After a save: set or clear what the request asked for; when it said nothing, drop a method whose cash / bank account
   the voucher no longer uses (the account was changed in this edit). */
async function syncPaymentMethod(sb, voucher, wanted, body, actor) {
  try {
    if (wanted !== undefined) {
      const res = await sb.rpc('acc_set_voucher_payment_method', { p_voucher: voucher.id, p_method: wanted, p_actor: actor || null });
      if (res.error) {
        if (['42883', 'PGRST202', '42P01', 'PGRST205'].includes(res.error.code)) return null;   // v47 not applied yet
        throw fromDatabase(res.error, 'payment method');
      }
      return res.data ? res.data.payment_method : null;
    }
    const current = await paymentMethodOf(sb, voucher.id);
    if (!current) return null;
    const { data } = await sb.from('acc_payment_methods').select('money_account_id').eq('id', current.id).maybeSingle();
    if (data && data.money_account_id === voucher.money_account_id) return current;
    await sb.rpc('acc_set_voucher_payment_method', { p_voucher: voucher.id, p_method: null, p_actor: actor || null });
    return null;
  } catch (error) {
    if (error instanceof VoucherError) throw error;
    console.error('[accounting/vouchers] payment method:', error && error.message);
    return null;
  }
}

/* One lookup for a list of vouchers: id -> {name, name_ar}. */
async function paymentMethodNames(sb, ids) {
  const out = new Map();
  if (!ids.length) return out;
  try {
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await sb.from('acc_voucher_payment_methods').select('voucher_id,method_name,method_name_ar').in('voucher_id', ids.slice(i, i + 200));
      if (error) return out;
      for (const r of data || []) out.set(r.voucher_id, { name: r.method_name, name_ar: r.method_name_ar });
    }
  } catch (_) { /* a database without v47 has none */ }
  return out;
}
const withMethodNames = async (sb, rows) => {
  const names = await paymentMethodNames(sb, rows.map(r => r.id).filter(Boolean));
  return rows.map(r => ({ ...r, payment_method_name: (names.get(r.id) || {}).name || null, payment_method_name_ar: (names.get(r.id) || {}).name_ar || null }));
};

/* An approval rule (Settings -> Approvals) that applies to this voucher must be satisfied first. With no active rule, or
   before migration v43 is applied, nothing is asked and posting behaves exactly as before. */
async function assertApproved(sb, id) {
  let gate;
  try { gate = await rpc(sb, 'acc_voucher_approval_gate', { p_voucher: id }); } catch (error) {
    if (error && (error.code === 'NOT_INSTALLED' || error.code === 'NOT_FOUND')) return;   // posting answers for itself
    throw error;
  }
  if (gate && gate.ok === false) throw fail(gate.same_person ? 'APPROVAL_SAME_PERSON' : 'APPROVAL_REQUIRED');
}

async function postVoucher(sb, kind, id, expectedVersion, actor, allowControl = false) {
  await assertApproved(sb, idOf(id));
  const args = { p_id: idOf(id), p_kind: kindConfig(kind).kind, p_expected_version: requiredVersion(expectedVersion), p_actor: actor || null,
    p_allow_control: controlFor(kind, allowControl) };
  return rpc(sb, 'acc_post_voucher', args);
}

function reverseVoucher(sb, kind, id, body, actor) {
  const reason = String((body && body.reason) || '').trim().slice(0, 500);
  if (!reason) throw fail('REASON_REQUIRED');
  const args = { p_id: idOf(id), p_kind: kindConfig(kind).kind, p_reason: reason, p_expected_version: requiredVersion(body && body.expected_version), p_actor: actor || null };
  if (body && body.date !== undefined && body.date !== null && body.date !== '') {
    if (!rules.DATE.test(String(body.date))) throw fail('INVALID_DATE');
    args.p_date = String(body.date);
  }
  return rpc(sb, 'acc_reverse_voucher', args);
}

function allocateVoucher(sb, kind, id, body, actor, headerKey) {
  const key = rules.requestKey(headerKey, body);
  if (!key) throw fail('IDEMPOTENCY_KEY_REQUIRED');
  const payload = {
    voucher_id: idOf(id), kind: kindConfig(kind).kind, expected_version: requiredVersion(body && body.expected_version),
    idempotency_key: key, allocations: rules.cleanAllocations(kind, body),
  };
  return rpc(sb, 'acc_allocate_voucher', { p_payload: payload, p_actor: actor || null });
}

const deleteDraft = (sb, kind, id, actor) => rpc(sb, 'acc_delete_draft_voucher', { p_id: idOf(id), p_kind: kindConfig(kind).kind, p_actor: actor || null });

/* The open documents of the party, as the register shows them (posting checks them again). */
async function openDocuments(sb, kind, partyName) {
  const cfg = kindConfig(kind);
  if (cfg.shape !== 'party') throw fail('INVALID_PAYMENT_TARGET');
  const party = String(partyName || '').trim().slice(0, 200);
  if (!party) throw fail('PARTY_REQUIRED');
  return rpc(sb, 'acc_voucher_open_documents', { p_party_type: cfg.partyType, p_party_name: party });
}

/* ------------------------------------------------------------------ choices for the editor */

const CHART_COLUMNS = 'id,account_code,name,name_ar,account_type,is_postable,is_active';

async function allRows(sb, table, columns, order, what) {
  const all = [];
  for (let page = 0; page < 10; page += 1) {
    const { rows } = await select(sb.from(table).select(columns).order(order).range(page * 1000, page * 1000 + 999), what);
    all.push(...rows);
    if (rows.length < 1000) break;
  }
  return all;
}

/* Cash and bank accounts a voucher may use (active ones), and the chart accounts an account line may name: postable,
   active, typed, not a control account a receipt or payment may never post to, and not a cash or bank account (money
   between those moves with a transfer). The database checks every one again when the voucher is posted. */
async function accountOptions(sb, kind) {
  const cfg = kindConfig(kind);
  const [money, chart, keys, taxCodes] = await Promise.all([
    select(sb.from('acc_money_accounts').select('id,name,name_ar,kind,account_id,is_active').order('name'), 'money accounts'),
    allRows(sb, 'acc_chart_of_accounts', CHART_COLUMNS, 'account_code', 'chart of accounts'),
    select(sb.from('acc_posting_accounts').select('key,account_id'), 'posting accounts'),
    /* An expense line may carry a tax code; the database computes its tax from the code's rate. */
    cfg.shape === 'expense'
      ? select(sb.from('acc_tax_codes').select('id,code,name,name_ar,rate_pct,tax_type,is_active').eq('is_active', true).order('code'), 'tax codes')
      : { rows: [] },
  ]);
  /* A manual journal may post to cash and bank accounts, and to output VAT, input VAT and inventory with Manage (each
     marked with its key); receivables and payables never. Every other kind: none of these. */
  const journal = cfg.shape === 'journal';
  const blockedKeys = journal ? ['receivables', 'payables'] : ['receivables', 'payables', 'output_vat', 'input_vat', 'inventory', 'cash', 'bank'];
  const blocked = new Set(keys.rows.filter(k => blockedKeys.includes(k.key)).map(k => k.account_id));
  if (!journal) for (const m of money.rows) blocked.add(m.account_id);
  const controlKey = new Map(keys.rows.filter(k => ['output_vat', 'input_vat', 'inventory'].includes(k.key)).map(k => [k.account_id, k.key]));
  const byId = new Map(chart.map(a => [a.id, a]));
  return {
    money_accounts: money.rows.filter(m => m.is_active).map(m => {
      const acc = byId.get(m.account_id);
      return { id: m.id, name: m.name, name_ar: m.name_ar, kind: m.kind, account_code: acc ? acc.account_code : null };
    }),
    /* A transfer has no account lines: only the cash and bank accounts above. */
    accounts: cfg.shape === 'transfer' ? [] : chart.filter(a => a.is_active && a.is_postable && a.account_type && !blocked.has(a.id)
        && (cfg.shape !== 'expense' || ['Expense', 'Asset'].includes(a.account_type)))
      .map(a => ({ id: a.id, account_code: a.account_code, name: a.name, name_ar: a.name_ar, account_type: a.account_type,
        ...(journal && controlKey.has(a.id) ? { control_key: controlKey.get(a.id) } : {}) })),
    tax_codes: taxCodes.rows.map(t => ({ id: t.id, code: t.code, name: t.name, name_ar: t.name_ar, rate_pct: t.rate_pct, tax_type: t.tax_type })),
    payment_methods: await paymentMethodOptions(sb, money.rows),
  };
}

/* The active payment methods (Settings -> Payment methods, v41) that go through an active cash or bank account, so a
   voucher form can offer "Cash", "Visa", "Bank transfer" and fill the account from the choice. A database without
   v41, or a method with no cash / bank account yet, simply offers nothing: the form keeps working with the account list. */
async function paymentMethodOptions(sb, moneyRows) {
  try {
    const res = await sb.from('acc_payment_methods').select('id,name,name_ar,method_type,money_account_id,is_default').eq('is_active', true).order('sort_order');
    if (res.error || !Array.isArray(res.data)) return [];
    const live = new Set((moneyRows || []).filter(m => m.is_active).map(m => m.id));
    return res.data.filter(x => x.money_account_id && live.has(x.money_account_id))
      .map(x => ({ id: x.id, name: x.name, name_ar: x.name_ar, method_type: x.method_type, money_account_id: x.money_account_id, is_default: !!x.is_default }));
  } catch (_) { return []; }
}

/* ------------------------------------------------------------------ attachments (v25 voucher scope) */

const ATTACHMENT_COLUMNS = 'id,file_name,content_type,byte_size,sha256,note,uploaded_by,created_at';

function attachmentFailure(error, fallback) {
  const mapped = attachmentRules.mapDbError(error) || rules.mapDatabaseError(error);
  if (mapped) return mapped;
  console.error('[accounting/vouchers] attachment:', error && error.message);
  return new attachmentRules.AttachmentError('FAILED', fallback || 'The attachment request could not be completed. Nothing was changed.', 500);
}

async function uploaderNames(sb, ids) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return new Map();
  const { data, error } = await sb.from('platform_users').select('id,email,full_name').in('id', unique);
  if (error) { console.error('[accounting/vouchers] uploader lookup:', error.message); return new Map(); }
  return new Map((data || []).map(u => [u.id, (u.full_name && u.full_name.trim()) || u.email || null]));
}

async function voucherExists(sb, kind, id) {
  const { data, error } = await sb.from('acc_vouchers').select('id,kind').eq('id', idOf(id)).limit(1);
  if (error) throw attachmentFailure(error, 'Attachments could not be loaded.');
  return !!(data && data[0] && data[0].kind === kind);
}

async function listAttachments(sb, kind, id) {
  if (!(await voucherExists(sb, kind, id))) throw fail('NOT_FOUND');
  const { data, error } = await sb.from('acc_attachments').select(ATTACHMENT_COLUMNS).eq('voucher_id', id).is('deleted_at', null)
    .order('created_at', { ascending: false }).limit(500);
  if (error) throw attachmentFailure(error, 'Attachments could not be loaded.');
  const names = await uploaderNames(sb, (data || []).map(r => r.uploaded_by));
  return (data || []).map(({ uploaded_by, ...row }) => ({ ...row, uploaded_by_name: names.get(uploaded_by) || null }));
}

/* `file` is attachments.checkUpload(); `buffer` the bytes it was computed from. */
async function addAttachment(sb, kind, id, file, buffer, note, actor) {
  const { data, error } = await sb.rpc('acc_voucher_attachment_add', {
    p_voucher: idOf(id), p_kind: kindConfig(kind).kind, p_file_name: file.file_name, p_content_type: file.content_type,
    p_content_base64: Buffer.from(buffer).toString('base64'), p_note: note || null, p_actor: actor || null,
  });
  if (error) throw attachmentFailure(error, 'The file could not be saved. Nothing was attached.');
  if (!data || !data.attachment || data.attachment.sha256 !== file.sha256) {
    console.error('[accounting/vouchers] stored hash differs from the uploaded file');
    throw new attachmentRules.AttachmentError('FAILED', 'The file could not be verified after saving. Remove it and upload it again.', 500);
  }
  const names = await uploaderNames(sb, [data.attachment.uploaded_by]);
  const { id: attachmentId, file_name, content_type, byte_size, sha256, note: savedNote, created_at, uploaded_by } = data.attachment;
  return { attachment: { id: attachmentId, file_name, content_type, byte_size, sha256, note: savedNote, created_at, uploaded_by_name: names.get(uploaded_by) || null }, duplicate: !!data.duplicate };
}

async function removeAttachment(sb, kind, id, attachmentId, actor) {
  if (!UUID.test(String(attachmentId || ''))) throw fail('NOT_FOUND');
  const { data, error } = await sb.rpc('acc_voucher_attachment_delete', { p_voucher: idOf(id), p_kind: kindConfig(kind).kind, p_id: attachmentId, p_actor: actor || null });
  if (error) throw attachmentFailure(error, 'The attachment could not be removed.');
  return { id: attachmentId, replayed: !!(data && data.replayed) };
}

async function attachmentContent(sb, kind, id, attachmentId) {
  if (!UUID.test(String(attachmentId || ''))) throw fail('NOT_FOUND');
  const { data, error } = await sb.rpc('acc_voucher_attachment_content', { p_voucher: idOf(id), p_kind: kindConfig(kind).kind, p_id: attachmentId });
  if (error) throw attachmentFailure(error, 'The file could not be read.');
  if (!data || !data.content_base64) throw fail('NOT_FOUND');
  const buffer = Buffer.from(data.content_base64, 'base64');
  if (buffer.length !== Number(data.byte_size)) {
    console.error('[accounting/vouchers] stored size differs from the bytes read');
    throw new attachmentRules.AttachmentError('FAILED', 'The file could not be read.', 500);
  }
  return { meta: { id: data.id, file_name: data.file_name, content_type: data.content_type, byte_size: data.byte_size, sha256: data.sha256 }, buffer };
}

/* ------------------------------------------------------------------ print */

/* A posted or reversed voucher as the print page renders it. Allocation lines read each document's history the same
   way the per-document vouchers do (lib/paymentVoucher.js), so "open after this voucher" means the same everywhere. */
async function printData(sb, kind, id) {
  const doc = await document(sb, kind, id);
  const v = doc.voucher;
  if (v.status === 'Draft') throw fail('NO_VOUCHER_YET');
  const lines = [];
  if (v.counterpart === 'party' && v.payment_id) {
    const { rows } = await select(sb.from('acc_payment_allocations').select('invoice_id,bill_id,source_record_type,source_external_id,amount,created_at')
      .eq('payment_id', v.payment_id).order('created_at'), 'allocations');
    for (const row of rows) {
      let found;
      if (row.source_external_id) found = await sourceTarget(sb, row.source_record_type === 'sales_invoice' ? 'invoice' : 'bill', row.source_external_id);
      else if (row.invoice_id) found = await nativeTarget(sb, 'invoice', row.invoice_id);
      else if (row.bill_id) found = await nativeTarget(sb, 'bill', row.bill_id);
      else continue;
      lines.push(allocationLine(v.payment_id, found.target, row.amount, found.history));
    }
  }
  const money = doc.money_account;
  const [account, user, reversal] = await Promise.all([
    money ? select(sb.from('acc_chart_of_accounts').select('account_code,name,name_ar').eq('id', money.account_id).limit(1), 'account') : null,
    /* Who posted it is a label: a failed lookup prints without the name instead of failing the voucher. */
    v.posted_by ? Promise.resolve(sb.from('platform_users').select('id,full_name,email').eq('id', v.posted_by).limit(1)).then(r => {
      if (r.error) { console.error('[accounting/vouchers] user lookup:', r.error.message); return null; }
      return { rows: r.data || [] };
    }) : null,
    v.reversal_entry_id ? select(sb.from('acc_journal_entries').select('id,journal_number,entry_date').eq('id', v.reversal_entry_id).limit(1), 'journal') : null,
  ]);
  const voucher = rules.printVoucher(doc, {
    lines, account: account && account.rows[0], recordedBy: user && user.rows[0], reversalJournal: reversal && reversal.rows[0],
  });
  voucher.payment_method = await paymentMethodOf(sb, v.id);
  voucher.template = pick(await require('./templateSettings').loadForPrint(sb));
  if (voucher.currency === 'SAR') voucher.amount_in_words = { en: amountInWords(voucher.amount), ar: amountInWordsAr(voucher.amount) };
  return voucher;
}

/* ------------------------------------------------------------------ cash and bank accounts */

/* Balances of every cash/bank account as of a day, and the chart accounts one may be created on (postable, active,
   Asset; the database checks the full rule when it is saved). */
/* The day balances are read as of: absent = today (the database's default); anything else must be a real date, or the
   request is refused (400) instead of silently answering for another day. */
/* No as_of means today in the company's time zone: the database's current_date is the UTC date,
   which is still yesterday between 00:00 and 03:00 in Saudi Arabia. */
function asOfDay(asOf) {
  if (asOf === undefined || asOf === null || asOf === '') return today();
  const day = String(asOf).trim();
  if (!rules.DATE.test(day) || Number.isNaN(new Date(`${day}T00:00:00Z`).getTime()) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day) throw fail('INVALID_DATE');
  return day;
}

async function moneyAccounts(sb, asOf) {
  const day = asOfDay(asOf);
  const balances = await rpc(sb, 'acc_money_account_balances', { p_as_of: day });
  const [chart, used, keys] = await Promise.all([
    allRows(sb, 'acc_chart_of_accounts', CHART_COLUMNS, 'account_code', 'chart of accounts'),
    select(sb.from('acc_money_accounts').select('account_id'), 'money accounts'),
    select(sb.from('acc_posting_accounts').select('key,account_id'), 'posting accounts'),
  ]);
  const taken = new Set(used.rows.map(r => r.account_id));
  const control = new Map(keys.rows.filter(k => !['cash', 'bank'].includes(k.key)).map(k => [k.account_id, k.key]));
  return {
    ...balances,
    chart_options: chart.filter(a => a.is_active && a.is_postable && a.account_type === 'Asset' && !control.has(a.id))
      .map(a => ({ id: a.id, account_code: a.account_code, name: a.name, name_ar: a.name_ar, in_use: taken.has(a.id) })),
  };
}

/* Ledger balance of every cash and bank account as of a day (acc_money_account_balances), for /api/banking. */
async function balances(sb, asOf) {
  const day = asOfDay(asOf);
  return rpc(sb, 'acc_money_account_balances', { p_as_of: day });
}

function saveMoneyAccount(sb, body, actor) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const payload = {};
  if (b.id !== undefined && b.id !== null && b.id !== '') payload.id = idOf(b.id);
  for (const key of ['name', 'name_ar']) {
    if (b[key] !== undefined) {
      const value = String(b[key] ?? '').trim();
      if (value.length > 120) throw fail('MONEY_ACCOUNT_NAME_REQUIRED');
      payload[key] = value;
    }
  }
  if (b.kind !== undefined) payload.kind = String(b.kind);
  if (b.account_id !== undefined) {
    if (!UUID.test(String(b.account_id || ''))) throw fail('ACCOUNT_NOT_FOUND');
    payload.account_id = String(b.account_id);
  }
  if (b.is_active !== undefined) {
    if (typeof b.is_active !== 'boolean') throw fail('INVALID_PATCH');
    payload.is_active = b.is_active;
  }
  return rpc(sb, 'acc_save_money_account', { p_payload: payload, p_actor: actor || null });
}

module.exports = {
  VoucherError, actorOf, capabilities, listVouchers, exportVouchers, getVoucher, saveDraft, postVoucher, reverseVoucher,
  allocateVoucher, deleteDraft, openDocuments, accountOptions, paymentMethodOptions, listAttachments, addAttachment, removeAttachment,
  attachmentContent, printData, moneyAccounts, balances, saveMoneyAccount,
};

'use strict';

/* Editable customer and supplier master for Accounting.

   Accounting owns no party table of its own. It edits the rows the other applications already use, so one customer
   or supplier is one row everywhere:

     customers  public.customers   supabase/apps-schema-v3.sql (create) + apps-schema-v9-shared-customers.sql (columns
                                   taken over from qt_customers). QuotePro (apps/quotation/app/api/customers), Projects
                                   and CRM read and write this table. qt_customers still exists but QuotePro's customer
                                   API has not used it since v9, so a row written there would not appear in QuotePro
                                   (PROJECT_STRUCTURE.md, "Customers": customers is canonical, qt_customers is a stale
                                   predecessor that must not be resurrected).
     suppliers  public.qt_suppliers supabase/quotation-schema.sql (create) + quotation-schema-v3/v5/v6 (added columns).
                                   QuotePro (apps/quotation/app/api/suppliers) writes it; Inventory reads it.

   Rules kept identical to QuotePro so its screens read these rows correctly:
     - customers: the phone is stored in mobile_number; full_name is NOT NULL and mirrors company_name;
       company_name = English name, else Arabic name (lib/crud.js applyBilingual, without its dictionary translation);
     - a row with deleted_at set was deleted in QuotePro or Projects: it is never listed, read or changed here;
     - status is 'active' (column default) or 'inactive' (Inventory treats qt_suppliers.status 'inactive' as not
       active). Accounting deactivates and reactivates through status and never sets deleted_at, so nothing is removed
       from another application's history;
     - every write is recorded in qt_audit_logs, the table QuotePro's Audit Log page reads.

   Nothing here formats an HTTP answer. A failure is a PartyError with a status, a code and a message that is safe to
   show; database error text is logged on the server and never returned. */

const KINDS = {
  customer: {
    table: 'customers',
    noun: 'customer',
    /* API field -> column */
    fields: {
      name: 'company_name', name_en: 'company_name_en', name_ar: 'company_name_ar',
      contact_person: 'contact_person', phone: 'mobile_number', phone2: 'phone2', email: 'email',
      address: 'address', city: 'city', country: 'country', vat_number: 'vat_number', cr_number: 'cr_number',
      customer_type: 'customer_type', code: 'code', notes: 'notes',
    },
    extraColumns: ['full_name'],
    search: ['company_name', 'company_name_en', 'company_name_ar', 'full_name', 'contact_person', 'mobile_number', 'vat_number', 'email', 'code'],
    orderBy: 'full_name',
  },
  supplier: {
    table: 'qt_suppliers',
    noun: 'supplier',
    fields: {
      name: 'name', name_en: 'name_en', name_ar: 'name_ar',
      contact_person: 'contact_person', phone: 'phone', email: 'email',
      address: 'address', country: 'country', vat_number: 'vat_number', cr_number: 'cr_number',
      payment_terms: 'payment_terms', notes: 'notes',
    },
    extraColumns: [],
    search: ['name', 'name_en', 'name_ar', 'contact_person', 'phone', 'vat_number', 'email'],
    orderBy: 'name',
  },
};
const SYSTEM_COLUMNS = ['id', 'status', 'created_at', 'updated_at'];
const STATUSES = ['active', 'inactive'];
/* The customer types QuotePro offers (apps/quotation/app/(protected)/customers/page.js TYPES). */
const CUSTOMER_TYPES = ['hotel', 'contractor', 'individual', 'engineer', 'government', 'other'];
const AUDIT_TABLE = 'qt_audit_logs';

const LIMITS = {
  name: 200, name_en: 200, name_ar: 200, contact_person: 120, phone: 30, phone2: 30, email: 254, address: 500,
  city: 80, country: 80, vat_number: 20, cr_number: 30, customer_type: 20, code: 40, payment_terms: 120, notes: 2000,
};
const PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 500;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}(:?\d{2})?)$/;
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const PHONE_RE = /^[0-9+()\-\s./]{3,30}$/;
const SAUDI_VAT_RE = /^3\d{13}3$/;
const FOREIGN_TAX_RE = /^[A-Za-z0-9]{5,20}$/;
const ARABIC_RE = /[\u0600-\u06FF]/;
const SAUDI_NAMES = ['', 'sa', 'ksa', 'saudi', 'saudi arabia', 'kingdom of saudi arabia', 'السعودية', 'المملكة العربية السعودية'];

const FIELD_MESSAGES = {
  NAME_REQUIRED: 'The name is required.',
  NO_HTML: 'The characters < and > are not allowed.',
  TOO_LONG: 'This value is too long.',
  INVALID: 'This value is not valid.',
  VAT_INVALID: 'A Saudi VAT number has 15 digits and starts and ends with 3.',
  TAX_NUMBER_INVALID: 'A tax number has 5 to 20 letters or digits.',
  EMAIL_INVALID: 'The email address is not valid.',
  PHONE_INVALID: 'The phone number may hold digits, spaces and + - ( ) only.',
  TYPE_INVALID: 'Unknown customer type.',
};

class PartyError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.name = 'PartyError';
    this.status = status;
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

function kindOf(kind) {
  const cfg = KINDS[kind];
  if (!cfg) throw new PartyError(400, 'UNKNOWN_KIND', 'Unknown party type.');
  return cfg;
}

function columnsOf(kind) {
  const cfg = kindOf(kind);
  return [...SYSTEM_COLUMNS, ...new Set([...Object.values(cfg.fields), ...cfg.extraColumns])];
}

/* ── Pure normalisation and validation ─────────────────────────────────────────────────────────────────────────── */

const hasArabic = text => ARABIC_RE.test(String(text || ''));

/* Arabic-Indic and Eastern Arabic digits become 0-9, so a number typed on an Arabic keyboard is stored as digits. */
function toAsciiDigits(text) {
  return String(text).replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660)).replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0));
}

/* undefined = not sent; null = empty; otherwise trimmed text with control characters removed. Anything that is not
   text or a number is refused by the caller (INVALID). */
function cleanText(value, { multiline = false } = {}) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return NaN;
  let text = String(value).normalize('NFC');
  if (multiline) {
    text = text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000B-\u001F\u007F]+/g, ' ')
      .split('\n').map(line => line.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  } else {
    text = text.replace(/[\u0000-\u001F\u007F]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return text === '' ? null : text;
}

function normaliseVat(value) {
  const text = cleanText(value);
  if (text === undefined || text === null || Number.isNaN(text)) return text;
  return toAsciiDigits(text).replace(/[\s-]+/g, '') || null;
}
const isSaudiVat = value => SAUDI_VAT_RE.test(String(value || ''));
const isSaudiCountry = country => SAUDI_NAMES.includes(String(country || '').trim().toLowerCase());

/* What a request may set, as cleaned API fields, and what is wrong with it.
     before = null   a new party: the name is required and every sent field is checked;
     before = row    an edit: a field equal to the stored value is left alone and not re-checked, so a legacy value
                     that would not pass today (an old import) never blocks correcting another field.
   Returns { ok, value, errors }: `value` holds only the fields to write, `errors` is { field: CODE }. */
function validateParty(kind, input, { before = null } = {}) {
  const cfg = kindOf(kind);
  const errors = {};
  const value = {};
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const stored = field => (before ? before[cfg.fields[field]] ?? null : null);

  const cleaned = {};
  for (const field of Object.keys(cfg.fields)) {
    let v = field === 'vat_number' ? normaliseVat(body[field]) : cleanText(body[field], { multiline: field === 'notes' || field === 'address' });
    if (v !== undefined && v !== null && !Number.isNaN(v) && (field === 'phone' || field === 'phone2' || field === 'cr_number')) v = toAsciiDigits(v);
    cleaned[field] = v;
  }

  /* Names. QuotePro keeps an English and an Arabic name and a canonical one (English, else Arabic). A single `name`
     (the invoice form's quick add) fills the column of the language it is written in. */
  const nameFields = ['name', 'name_en', 'name_ar'];
  if (!before || nameFields.some(f => cleaned[f] !== undefined)) {
    for (const f of nameFields) if (Number.isNaN(cleaned[f])) errors[f] = 'INVALID';
    if (!nameFields.some(f => errors[f])) {
      const typed = cleaned.name || null;
      const pairSent = cleaned.name_en !== undefined || cleaned.name_ar !== undefined;
      let en = null;
      let ar = null;
      if (pairSent) {
        en = cleaned.name_en !== undefined ? cleaned.name_en : stored('name_en');
        ar = cleaned.name_ar !== undefined ? cleaned.name_ar : stored('name_ar');
        if (!en && !ar && typed) { if (hasArabic(typed)) ar = typed; else en = typed; }
      } else if (typed) {
        /* The other language keeps what is stored. */
        if (hasArabic(typed)) { ar = typed; en = stored('name_en'); } else { en = typed; ar = stored('name_ar'); }
      }
      const canonical = en || ar || null;
      if (!canonical) errors.name = 'NAME_REQUIRED';
      /* A problem is reported on the field the caller actually sent. */
      for (const [f, v] of [['name_en', en], ['name_ar', ar]]) {
        if (!v || (before && v === stored(f))) continue;
        const key = cleaned[f] !== undefined ? f : 'name';
        if (/[<>]/.test(v)) errors[key] = 'NO_HTML';
        else if (v.length > LIMITS[f]) errors[key] = 'TOO_LONG';
      }
      if (!nameFields.some(f => errors[f])) {
        for (const [f, v] of [['name', canonical], ['name_en', en || null], ['name_ar', ar || null]]) {
          if (!before || v !== stored(f)) value[f] = v;
        }
      }
    }
  }

  for (const field of Object.keys(cfg.fields)) {
    if (field === 'name' || field === 'name_en' || field === 'name_ar') continue;
    const v = cleaned[field];
    if (v === undefined) continue;
    if (Number.isNaN(v)) { errors[field] = 'INVALID'; continue; }
    if (before && v === stored(field)) continue;           // unchanged: not written, not re-checked
    if (v !== null) {
      if (/[<>]/.test(v)) { errors[field] = 'NO_HTML'; continue; }
      if (v.length > LIMITS[field]) { errors[field] = 'TOO_LONG'; continue; }
      if (field === 'email' && !EMAIL_RE.test(v)) { errors[field] = 'EMAIL_INVALID'; continue; }
      if ((field === 'phone' || field === 'phone2') && !PHONE_RE.test(v)) { errors[field] = 'PHONE_INVALID'; continue; }
      if (field === 'customer_type' && !CUSTOMER_TYPES.includes(v)) { errors[field] = 'TYPE_INVALID'; continue; }
    }
    value[field] = v;
  }

  /* The Saudi format applies to a party in Saudi Arabia (or with no country). A foreign party keeps its own tax
     number, checked for shape only. */
  if (value.vat_number) {
    const country = value.country !== undefined ? value.country : (before ? stored('country') : null);
    if (isSaudiCountry(country)) { if (!isSaudiVat(value.vat_number)) { errors.vat_number = 'VAT_INVALID'; delete value.vat_number; } }
    else if (!FOREIGN_TAX_RE.test(value.vat_number)) { errors.vat_number = 'TAX_NUMBER_INVALID'; delete value.vat_number; }
  }

  if (!before && kind === 'customer' && !value.customer_type && !errors.customer_type) value.customer_type = 'other';
  return { ok: Object.keys(errors).length === 0, value, errors };
}

/* Cleaned API fields -> columns of the real table. */
function toRow(kind, value) {
  const cfg = kindOf(kind);
  const row = {};
  for (const [field, v] of Object.entries(value)) if (cfg.fields[field]) row[cfg.fields[field]] = v;
  return row;
}

/* A stored row -> what the API answers. Customers created in Projects may have a full_name and no company_name. */
function toParty(kind, row) {
  if (!row) return null;
  const cfg = kindOf(kind);
  const party = { id: row.id, kind };
  for (const [field, column] of Object.entries(cfg.fields)) party[field] = row[column] ?? null;
  if (!party.name) party.name = party.name_en || party.name_ar || row.full_name || null;
  party.status = row.status === 'inactive' ? 'inactive' : 'active';
  party.created_at = row.created_at || null;
  party.updated_at = row.updated_at || null;
  return party;
}

/* The text of a search box as a PostgREST `or` filter: characters that would end or split the filter are removed
   (QuotePro's own rule, lib/crud.js searchTerms, plus quotes, backslash and the * wildcard). */
function searchFilter(kind, q) {
  const term = String(q || '').replace(/[%,()"\\*]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!term) return '';
  return kindOf(kind).search.map(column => `${column}.ilike.%${term}%`).join(',');
}

function parseListQuery(params) {
  const get = key => (params && typeof params.get === 'function' ? params.get(key) : params && params[key]) || '';
  const page = Math.max(1, parseInt(get('page'), 10) || 1);
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, parseInt(get('pageSize'), 10) || PAGE_SIZE));
  const status = ['active', 'inactive', 'all'].includes(get('status')) ? get('status') : 'active';
  return { q: String(get('q') || get('search') || '').trim(), page, pageSize, status };
}

/* ── Store ─────────────────────────────────────────────────────────────────────────────────────────────────────── */

function databaseFailure(operation, error) {
  console.error(`[accounting/parties] ${operation} failed:`, (error && error.code) || '', (error && error.message) || error);
  return new PartyError(500, 'DATABASE', 'The request could not be completed. Please try again.');
}
const actorOf = actorId => (UUID_RE.test(String(actorId || '')) ? String(actorId) : null);
function requireId(kind, id) {
  if (!UUID_RE.test(String(id || ''))) throw new PartyError(404, 'NOT_FOUND', `This ${kindOf(kind).noun} was not found.`);
  return String(id);
}
function requireVersion(expected) {
  const text = String(expected || '').trim();
  if (!text) throw new PartyError(400, 'VERSION_REQUIRED', 'Reload the record and try again: its last-changed time was not sent.');
  if (!TIMESTAMP_RE.test(text) || Number.isNaN(Date.parse(text))) throw new PartyError(400, 'VERSION_INVALID', 'Reload the record and try again: its last-changed time is not valid.');
  return text;
}
const sameInstant = (a, b) => Date.parse(a) === Date.parse(b);

async function audit(sb, table, recordId, action, oldData, newData, actorId, ip) {
  try {
    const { error } = await sb.from(AUDIT_TABLE).insert({
      table_name: table, record_id: recordId, action, old_data: oldData || null, new_data: newData || null,
      actor_id: actorOf(actorId), ip: ip ? String(ip).slice(0, 64) : null,
    });
    if (error) console.error('[accounting/parties] audit entry not written:', error.message);
  } catch (error) { console.error('[accounting/parties] audit entry not written:', error && error.message); }
}

async function readRow(sb, kind, id) {
  const cfg = kindOf(kind);
  const { data, error } = await sb.from(cfg.table).select(columnsOf(kind).join(',')).eq('id', id).is('deleted_at', null).maybeSingle();
  if (error) throw databaseFailure(`read ${cfg.noun}`, error);
  return data || null;
}

async function listParties(sb, kind, query = {}) {
  const cfg = kindOf(kind);
  const { q, page, pageSize, status } = parseListQuery(query);
  let request = sb.from(cfg.table).select(columnsOf(kind).join(','), { count: 'exact' }).is('deleted_at', null);
  if (status === 'active') request = request.neq('status', 'inactive');
  else if (status === 'inactive') request = request.eq('status', 'inactive');
  const filter = searchFilter(kind, q);
  if (filter) request = request.or(filter);
  const from = (page - 1) * pageSize;
  const { data, count, error } = await request.order(cfg.orderBy, { ascending: true }).order('id', { ascending: true }).range(from, from + pageSize - 1);
  if (error) throw databaseFailure(`list ${cfg.noun}s`, error);
  return { parties: (data || []).map(row => toParty(kind, row)), total: count || 0, page, pageSize, status };
}

async function getParty(sb, kind, id) {
  const row = await readRow(sb, kind, requireId(kind, id));
  if (!row) throw new PartyError(404, 'NOT_FOUND', `This ${kindOf(kind).noun} was not found.`);
  return toParty(kind, row);
}

function validationError(kind, errors) {
  const first = Object.keys(errors)[0];
  return new PartyError(400, 'VALIDATION', FIELD_MESSAGES[errors[first]] || `Check the ${kindOf(kind).noun} details.`, { fields: errors });
}

/* A live party with the same name, or the same VAT number, already in the table. The match is a warning: the caller
   may create the party anyway (two branches can share a VAT number), but never by accident or by a double click. */
async function findDuplicate(sb, kind, value) {
  const cfg = kindOf(kind);
  const columns = columnsOf(kind).join(',');
  if (value.vat_number) {
    const { data, error } = await sb.from(cfg.table).select(columns).eq('vat_number', value.vat_number).is('deleted_at', null).limit(1);
    if (error) throw databaseFailure(`check ${cfg.noun} VAT number`, error);
    if (data && data[0]) return { row: data[0], match: 'vat_number' };
  }
  const pattern = String(value.name).replace(/[\\%_]/g, m => '\\' + m);
  const { data, error } = await sb.from(cfg.table).select(columns).ilike(cfg.fields.name, pattern).is('deleted_at', null).limit(1);
  if (error) throw databaseFailure(`check ${cfg.noun} name`, error);
  return data && data[0] ? { row: data[0], match: 'name' } : null;
}

async function createParty(sb, kind, input, { actorId, allowDuplicate = false, ip } = {}) {
  const cfg = kindOf(kind);
  const checked = validateParty(kind, input);
  if (!checked.ok) throw validationError(kind, checked.errors);
  if (!allowDuplicate) {
    const duplicate = await findDuplicate(sb, kind, checked.value);
    if (duplicate) {
      const existing = toParty(kind, duplicate.row);
      throw new PartyError(409, 'POSSIBLE_DUPLICATE',
        duplicate.match === 'vat_number' ? `A ${cfg.noun} with this VAT number is already in the list: ${existing.name}.` : `A ${cfg.noun} with this name is already in the list.`,
        { existing: { id: existing.id, name: existing.name, vat_number: existing.vat_number, status: existing.status }, match: duplicate.match });
    }
  }
  /* Empty fields are left out, so the column defaults apply (qt_suppliers.country, currency, contacts). */
  const row = {};
  for (const [column, v] of Object.entries(toRow(kind, checked.value))) if (v !== null && v !== undefined) row[column] = v;
  if (kind === 'customer') row.full_name = row.company_name;
  row.status = 'active';
  const actor = actorOf(actorId);
  if (actor) { row.created_by = actor; row.updated_by = actor; }
  const { data, error } = await sb.from(cfg.table).insert(row).select(columnsOf(kind).join(',')).single();
  if (error || !data) throw databaseFailure(`create ${cfg.noun}`, error || { message: 'no row returned' });
  await audit(sb, cfg.table, data.id, 'insert', null, data, actorId, ip);
  return toParty(kind, data);
}

/* One guarded write: it succeeds only while the row still carries the updated_at the caller read. */
async function guardedUpdate(sb, kind, before, patch, expected, { actorId, ip, action }) {
  const cfg = kindOf(kind);
  const write = { ...patch, updated_at: new Date().toISOString() }; // public.customers also stamps it in a trigger
  const actor = actorOf(actorId);
  if (actor) write.updated_by = actor;
  const { data, error } = await sb.from(cfg.table).update(write).eq('id', before.id).eq('updated_at', expected).is('deleted_at', null).select(columnsOf(kind).join(','));
  if (error) throw databaseFailure(`${action} ${cfg.noun}`, error);
  if (!data || !data.length) {
    const current = await readRow(sb, kind, before.id);
    if (!current) throw new PartyError(404, 'NOT_FOUND', `This ${cfg.noun} was not found.`);
    throw staleError(kind, current);
  }
  await audit(sb, cfg.table, before.id, action, before, data[0], actorId, ip);
  return toParty(kind, data[0]);
}
function staleError(kind, current) {
  return new PartyError(409, 'STALE', `This ${kindOf(kind).noun} was changed by someone else after you opened it. Reload it and make your change again.`, { current: toParty(kind, current) });
}

async function loadForWrite(sb, kind, id, expectedUpdatedAt) {
  const expected = requireVersion(expectedUpdatedAt);
  const before = await readRow(sb, kind, requireId(kind, id));
  if (!before) throw new PartyError(404, 'NOT_FOUND', `This ${kindOf(kind).noun} was not found.`);
  if (!sameInstant(before.updated_at, expected)) throw staleError(kind, before);
  return { before, expected };
}

async function updateParty(sb, kind, id, input, { expectedUpdatedAt, actorId, ip } = {}) {
  const { before, expected } = await loadForWrite(sb, kind, id, expectedUpdatedAt);
  const checked = validateParty(kind, input, { before });
  if (!checked.ok) throw validationError(kind, checked.errors);
  const patch = toRow(kind, checked.value);
  if (!Object.keys(patch).length) return { party: toParty(kind, before), changed: false };
  /* full_name follows company_name only while it was its mirror (QuotePro's rule). A different full_name was typed in
     Projects as the person's name and is left as it is. */
  if (kind === 'customer' && patch.company_name !== undefined && (!before.full_name || before.full_name === before.company_name)) patch.full_name = patch.company_name;
  return { party: await guardedUpdate(sb, kind, before, patch, expected, { actorId, ip, action: 'update' }), changed: true };
}

/* Deactivate ('inactive') or reactivate ('active'). Never a delete: deleted_at is not touched. */
async function setPartyStatus(sb, kind, id, status, { expectedUpdatedAt, actorId, ip } = {}) {
  if (!STATUSES.includes(status)) throw new PartyError(400, 'STATUS_INVALID', 'Unknown status.');
  const { before, expected } = await loadForWrite(sb, kind, id, expectedUpdatedAt);
  if ((before.status === 'inactive' ? 'inactive' : 'active') === status) return { party: toParty(kind, before), changed: false };
  return { party: await guardedUpdate(sb, kind, before, { status }, expected, { actorId, ip, action: 'status' }), changed: true };
}

module.exports = {
  KINDS, STATUSES, CUSTOMER_TYPES, LIMITS, FIELD_MESSAGES, AUDIT_TABLE, PAGE_SIZE, MAX_PAGE_SIZE, PartyError,
  columnsOf, hasArabic, toAsciiDigits, cleanText, normaliseVat, isSaudiVat, isSaudiCountry,
  validateParty, toRow, toParty, searchFilter, parseListQuery,
  listParties, getParty, createParty, updateParty, setPartyStatus,
};

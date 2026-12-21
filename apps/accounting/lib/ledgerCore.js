'use strict';

/* Ledger core (supabase/acc-schema-v32-ledger-core.sql): the rules the screens and the API share for the chart of
   accounts tree, account and cost-centre statements, journal entries and recurring templates. Pure: no database, no
   network. The database functions decide and audit every change; this module shapes what they return.

   Money: amounts arrive as numbers or decimal text with up to SmartLife's own decimals. Sums here are done in
   ten-thousandths (4 decimals, the precision the screens show) with integer arithmetic, so a parent's total is exactly
   the sum of its children as shown, and nothing is rounded to two decimals. */

const ACCOUNT_TYPES = ['Asset', 'Liability', 'Equity', 'Revenue', 'Expense'];
const COST_CENTER_TYPES = ['department', 'project', 'warehouse', 'other'];
const FREQUENCIES = ['daily', 'weekly', 'monthly', 'quarterly', 'yearly'];

/* ACC:* codes raised by v32 (and the v25 functions it calls) -> [HTTP status, English, Arabic]. */
const ERRORS = {
  INVALID_PATCH: [400, 'The request is not valid.', 'الطلب غير صالح.'],
  INVALID_INPUT: [400, 'One of the values is not valid (check dates and numbers).', 'إحدى القيم غير صالحة (تحقق من التواريخ والأرقام).'],
  ACCOUNT_REQUIRED: [400, 'Choose an account.', 'اختر حساباً.'],
  ACCOUNT_NOT_FOUND: [404, 'That account does not exist.', 'هذا الحساب غير موجود.'],
  ACCOUNT_CODE_INVALID: [400, 'The account number may hold letters, digits, dots and dashes (up to 40).', 'رقم الحساب يقبل الحروف والأرقام والنقاط والشرطات (حتى 40).'],
  ACCOUNT_CODE_EXISTS: [409, 'Another account already has this number.', 'يوجد حساب آخر بهذا الرقم.'],
  ACCOUNT_CODE_LOCKED: [409, 'The number of an account with history, sub-accounts or historical records cannot change.', 'لا يمكن تغيير رقم حساب له حركات أو حسابات فرعية أو سجلات تاريخية.'],
  ACCOUNT_NAME_REQUIRED: [400, 'The account needs a name.', 'يجب إدخال اسم الحساب.'],
  ACCOUNT_NAME_TOO_LONG: [400, 'Account names are limited to 200 characters.', 'اسم الحساب لا يتجاوز 200 حرف.'],
  DESCRIPTION_TOO_LONG: [400, 'The description is limited to 1000 characters.', 'الوصف لا يتجاوز 1000 حرف.'],
  INVALID_ACCOUNT_TYPE: [400, 'Unknown account type.', 'نوع حساب غير معروف.'],
  INVALID_CURRENCY: [400, 'The currency must be a three-letter code such as SAR.', 'العملة رمز من ثلاثة أحرف مثل SAR.'],
  INVALID_BRANCH: [400, 'Unknown branch.', 'فرع غير معروف.'],
  PARENT_NOT_FOUND: [404, 'The parent no longer exists.', 'الحساب الرئيسي غير موجود.'],
  PARENT_CYCLE: [409, 'An account cannot be placed under itself or under one of its own sub-accounts.', 'لا يمكن وضع الحساب تحت نفسه أو تحت أحد حساباته الفرعية.'],
  PARENT_INACTIVE: [409, 'The parent is inactive. Restore it first.', 'الحساب الرئيسي غير نشط. أعد تفعيله أولاً.'],
  ACCOUNT_IN_USE: [409, 'This account carries history. Changing its type or parent needs an administrator correction with a reason; deleting it is not possible.', 'هذا الحساب له حركات. تغيير نوعه أو الحساب الرئيسي يحتاج تصحيحاً إدارياً مع السبب، ولا يمكن حذفه.'],
  ACCOUNT_IMPORTED: [409, 'Accounts with historical records are never deleted; deactivate it instead.', 'الحسابات ذات السجلات التاريخية لا تحذف؛ يمكن إيقافها.'],
  ACCOUNT_IS_MAPPED: [409, 'The account is used by a posting role in Accounting setup.', 'الحساب مستخدم في إعداد الترحيل.'],
  ACCOUNT_TYPE_NOT_PLAUSIBLE: [409, 'That type does not fit the posting role this account is mapped to.', 'هذا النوع لا يناسب دور الترحيل المرتبط بالحساب.'],
  ACCOUNT_HAS_ENTRIES: [409, 'The account has ledger entries and must stay postable.', 'الحساب له قيود ويجب أن يبقى قابلاً للترحيل.'],
  ACCOUNT_IS_MONEY_ACCOUNT: [409, 'The account backs an active cash or bank account.', 'الحساب مرتبط بصندوق أو بنك نشط.'],
  HAS_ACTIVE_CHILDREN: [409, 'Deactivate or archive the items below it first.', 'أوقف العناصر الفرعية أولاً.'],
  ACCOUNT_INACTIVE: [409, 'The account is inactive.', 'الحساب غير نشط.'],
  ACCOUNT_NOT_POSTABLE: [409, 'A heading cannot carry journal lines.', 'الحساب الرئيسي لا يقبل قيوداً.'],
  REASON_REQUIRED: [400, 'Give a reason (at least 5 characters).', 'اذكر السبب (5 أحرف على الأقل).'],
  REASON_TOO_LONG: [400, 'The reason is limited to 500 characters.', 'السبب لا يتجاوز 500 حرف.'],
  STALE_VERSION: [409, 'Someone changed this record meanwhile. Reload and try again.', 'تم تعديل السجل في الأثناء. أعد التحميل وحاول مجدداً.'],
  INVALID_DATE_RANGE: [400, 'Check the dates: the start must be on or before the end.', 'تحقق من التواريخ: البداية قبل النهاية أو مساوية لها.'],
  ENTRY_NOT_FOUND: [404, 'That journal entry does not exist.', 'هذا القيد غير موجود.'],
  IDEMPOTENCY_KEY_REQUIRED: [400, 'The request needs an Idempotency-Key.', 'الطلب يحتاج مفتاح تكرار.'],
  NO_LINES: [400, 'A journal needs at least two lines.', 'القيد يحتاج سطرين على الأقل.'],
  NOT_FOUND: [404, 'That record does not exist.', 'السجل غير موجود.'],
  NOT_DRAFT: [409, 'Only a draft can be changed this way.', 'يمكن تعديل المسودة فقط بهذه الطريقة.'],
  NOT_REVERSIBLE: [409, 'Only a posted journal can be reversed or corrected.', 'يمكن عكس أو تصحيح القيد المرحّل فقط.'],
  INVALID_AMOUNT: [400, 'Amounts have at most two decimals and each line one side only.', 'المبالغ بحد أقصى منزلتين عشريتين ولكل سطر جانب واحد.'],
  INVALID_VOUCHER_LINE: [400, 'Each line needs an account and either a debit or a credit.', 'كل سطر يحتاج حساباً ومديناً أو دائناً.'],
  UNBALANCED_JOURNAL: [400, 'Total debit must equal total credit.', 'يجب أن يتساوى مجموع المدين مع الدائن.'],
  INVALID_FREQUENCY: [400, 'Choose a frequency and an interval from 1 to 12.', 'اختر التكرار وفاصلاً من 1 إلى 12.'],
  NAME_REQUIRED: [400, 'Give the template a name.', 'أدخل اسم القالب.'],
  RECURRING_SCHEDULE_LOCKED: [409, 'Drafts were already generated: the start, frequency and interval are fixed.', 'تم إنشاء مسودات بالفعل: البداية والتكرار والفاصل ثابتة.'],
  RECURRING_ENDED: [409, 'This template has ended.', 'انتهى هذا القالب.'],
  RECURRING_NOT_ACTIVE: [409, 'Resume the template before generating drafts.', 'استأنف القالب قبل إنشاء المسودات.'],
  COST_CENTER_REQUIRED: [400, 'Choose a cost centre.', 'اختر مركز تكلفة.'],
  COST_CENTER_NOT_FOUND: [404, 'That cost centre does not exist.', 'مركز التكلفة غير موجود.'],
  COST_CENTER_CODE_INVALID: [400, 'The code may hold letters, digits, dots and dashes (up to 40).', 'الرمز يقبل الحروف والأرقام والنقاط والشرطات (حتى 40).'],
  COST_CENTER_CODE_EXISTS: [409, 'Another cost centre already has this code.', 'يوجد مركز تكلفة آخر بهذا الرمز.'],
  COST_CENTER_CODE_LOCKED: [409, 'The code of an imported or used cost centre cannot change.', 'لا يمكن تغيير رمز مركز تكلفة مستورد أو مستخدم.'],
  COST_CENTER_NAME_REQUIRED: [400, 'The cost centre needs a name (up to 200 characters).', 'يجب إدخال اسم مركز التكلفة (حتى 200 حرف).'],
  SOURCE_COST_CENTERS_EMPTY: [409, 'There is no historical cost-centre list to import.', 'لا توجد قائمة تاريخية لمراكز التكلفة للاستيراد.'],
  ISOLATION_NOT_SUPPORTED: [500, 'The request could not be completed. Nothing was changed.', 'تعذر إكمال الطلب. لم يتغير شيء.'],
  VOUCHER_DELETED: [409, 'That draft was deleted.', 'تم حذف هذه المسودة.'],
  IDEMPOTENCY_KEY_REUSED: [409, 'This request key was already used for something else.', 'مفتاح الطلب مستخدم لشيء آخر.'],
  PERIOD_CLOSED: [409, 'The period of that date is closed.', 'الفترة المحاسبية لهذا التاريخ مغلقة.'],
  BEFORE_CUTOVER: [409, 'The date is before the cutover date.', 'التاريخ قبل تاريخ التحول.'],
  ACCOUNT_NUMBER_HAS_HISTORY: [409, 'This number already carries imported history. Giving it to this account is an administrator mapping with a reason.', 'هذا الرقم له حركات مستوردة. ربطها بهذا الحساب ربط إداري يتطلب سبباً.'],
  COST_CENTER_CODE_HAS_HISTORY: [409, 'This code already carries imported history. Giving it to this cost centre is an administrator mapping with a reason.', 'هذا الرمز له حركات مستوردة. ربطها بهذا المركز ربط إداري يتطلب سبباً.'],
  USE_ACTIVE_ACTION: [400, 'Use Deactivate or Restore, which ask for a reason, to change whether an account is active.', 'استخدم إيقاف أو استعادة (مع ذكر السبب) لتغيير حالة الحساب.'],
  NO_FREE_NUMBER: [409, 'There is no free number of the same length below this parent. Type a number yourself.', 'لا يوجد رقم متاح بنفس الطول تحت هذا الحساب. أدخل الرقم يدوياً.'],
  FIELD_TOO_LONG: [400, 'One of the values is longer than allowed.', 'إحدى القيم أطول من المسموح.'],
};

class LedgerError extends Error {
  constructor(status, code, message, extra) { super(message); this.name = 'LedgerError'; this.status = status; this.code = code; this.extra = extra || {}; }
}

const errorOf = (code, extra) => {
  const [status, en, ar] = ERRORS[code] || [400, 'The request is not valid.', 'الطلب غير صالح.'];
  return new LedgerError(status, code, en, { error_ar: ar, ...(extra || {}) });
};

/* A database error -> LedgerError with a safe message, or null when it is not one of ours. */
function mapDbError(error) {
  const text = String((error && error.message) || '');
  const match = /ACC:([A-Z_]+)(?::([A-Za-z0-9_.-]+))?/.exec(text);
  if (match) {
    if (ERRORS[match[1]]) return errorOf(match[1], match[2] ? { key: match[2] } : undefined);
    return new LedgerError(409, match[1], 'The request was refused by the accounting rules. Nothing was changed.', { error_ar: 'رفضت القواعد المحاسبية الطلب. لم يتغير شيء.' });
  }
  if (/invalid input syntax|22P02|22007|22008|date\/time field value out of range/i.test(text)) return errorOf('INVALID_INPUT');
  return null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = value => typeof value === 'string' && UUID.test(value);
function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/* ---------- exact money in ten-thousandths ---------- */
function toUnits(value) {
  if (value === null || value === undefined || value === '') return 0;
  const text = typeof value === 'number' ? value.toFixed(8) : String(value).trim();
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) { const n = Number(text); return Number.isFinite(n) ? Math.round(n * 10000) : 0; }
  const frac = (m[3] || '').padEnd(5, '0');
  let units = Number(m[2]) * 10000 + Number(frac.slice(0, 4));
  if (Number(frac[4]) >= 5) units += 1;                 // half up on the fifth decimal, magnitude first
  return m[1] ? -units : units;
}
const fromUnits = units => units / 10000;
const sumUnits = values => values.reduce((t, v) => t + toUnits(v), 0);

function formatAmount(value, { decimals = 2, blankZero = false, places = null } = {}) {
  const units = typeof value === 'number' && !Number.isInteger(value) ? toUnits(value) : toUnits(value);
  if (blankZero && units === 0) return '';
  const n = fromUnits(units);
  const text = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: places === null ? decimals : places });
  return n < 0 ? `(${text})` : text;
}

/* ---------- trees (accounts and cost centres) ---------- */
/* items: flat rows with id and parentKey. Returns { roots, byId, cycles } where every node has children, depth (0 =
   root), path (ids from the root) and, when figures is given, own and total figures in units. A node whose parent is
   missing becomes a root (orphan = true); a node on a cycle is attached once as a root and flagged, never looped. */
function buildTree(items, { idKey = 'id', parentKey = 'parent_id', sortKey = 'account_code', figures = null } = {}) {
  const byId = new Map();
  for (const item of items) byId.set(item[idKey], { ...item, children: [], depth: 0, path: [], orphan: false, cycle: false });
  const roots = [];
  const cycles = [];
  for (const node of byId.values()) {
    const parentId = node[parentKey];
    if (!parentId) { roots.push(node); continue; }
    if (!byId.has(parentId)) { node.orphan = true; roots.push(node); continue; }
    /* cycle check: walk up from the parent; if we come back to this node it is on a cycle */
    let p = parentId; let guard = 0; let onCycle = false;
    while (p && guard++ <= byId.size) { if (p === node[idKey]) { onCycle = true; break; } p = byId.get(p) ? byId.get(p)[parentKey] : null; }
    if (onCycle) { node.cycle = true; cycles.push(node[idKey]); roots.push(node); continue; }
    byId.get(parentId).children.push(node);
  }
  const cmp = (a, b) => { const x = String(a[sortKey] ?? ''); const y = String(b[sortKey] ?? ''); return x < y ? -1 : x > y ? 1 : 0; };
  let maxDepth = 0;
  const visit = (node, depth, path) => {
    node.depth = depth; node.path = path; maxDepth = Math.max(maxDepth, depth);
    node.children.sort(cmp);
    let total = figures ? figures(node) : null;
    for (const child of node.children) {
      const sub = visit(child, depth + 1, [...path, node[idKey]]);
      if (figures) total = addFigures(total, sub);
    }
    if (figures) { node.own = figures(node); node.total = total; }
    node.descendants = node.children.reduce((t, c) => t + 1 + c.descendants, 0);
    return node.total;
  };
  roots.sort(cmp);
  for (const root of roots) visit(root, 0, []);
  return { roots, byId, cycles, maxDepth };
}
function addFigures(a, b) {
  const out = { ...a };
  for (const key of Object.keys(b || {})) out[key] = (out[key] || 0) + (b[key] || 0);
  return out;
}

/* Own figures of a chart row (in units) from the balances the database returned under 'own'. */
const accountFigures = row => ({
  balance: toUnits(row.own && row.own.balance), debit: toUnits(row.own && row.own.debit),
  credit: toUnits(row.own && row.own.credit), lines: Number((row.own && row.own.lines) || 0),
});

/* Depth-first rows that are visible given the expanded ids. */
function visibleRows(roots, expanded) {
  const out = [];
  const walk = nodes => { for (const node of nodes) { out.push(node); if (node.children.length && expanded.has(node.id)) walk(node.children); } };
  walk(roots);
  return out;
}
/* Ids of every node shallower than level (level 1 = only roots shown, nothing expanded). */
function expandToLevel(byId, level) {
  const out = new Set();
  for (const node of byId.values()) if (node.children.length && node.depth < level - 1) out.add(node.id);
  return out;
}
const expandAll = byId => new Set([...byId.values()].filter(n => n.children.length).map(n => n.id));

/* Arabic and English text compared without diacritics, tatweel and the alef/yaa/taa-marbuta variants. */
function normalizeText(value) {
  return String(value || '').toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ').trim();
}
/* Search by number (prefix or contains) or by Arabic/English name. Returns the matching ids and the ids to expand so
   every match is visible (its ancestors). */
function searchTree(byId, query, fields = ['account_code', 'name', 'name_ar']) {
  const q = normalizeText(query);
  const matches = new Set(); const expand = new Set();
  if (!q) return { matches, expand };
  for (const node of byId.values()) {
    if (fields.some(f => normalizeText(node[f]).includes(q))) {
      matches.add(node.id);
      for (const id of node.path) expand.add(id);
    }
  }
  return { matches, expand };
}
/* Rows of a tree search: matches and their ancestors only, in tree order. */
function filteredRows(roots, keep, expanded) {
  const out = [];
  const walk = nodes => { for (const node of nodes) { if (!keep.has(node.id)) continue; out.push(node); if (expanded.has(node.id)) walk(node.children); } };
  walk(roots);
  return out;
}
function keepSet(byId, { matches, expand }) { return new Set([...matches, ...expand]); }

/* ---------- statements ---------- */
const STATEMENT_COLUMNS = [
  { key: 'entry_no', en: 'Entry no.', ar: 'رقم القيد' },
  { key: 'entry_date', en: 'Date', ar: 'التاريخ' },
  { key: 'entry_time', en: 'Time', ar: 'الوقت', optional: true },
  { key: 'entry_kind', en: 'Type', ar: 'النوع' },
  { key: 'reference', en: 'Voucher / reference', ar: 'السند / المرجع' },
  { key: 'cost_center', en: 'Cost centre', ar: 'مركز التكلفة' },
  { key: 'branch_name', en: 'Branch', ar: 'الفرع', optional: true },
  { key: 'account', en: 'Account', ar: 'الحساب', optional: true },
  { key: 'description', en: 'Description', ar: 'البيان' },
  { key: 'debit', en: 'Debit', ar: 'مدين', money: true },
  { key: 'credit', en: 'Credit', ar: 'دائن', money: true },
  { key: 'balance', en: 'Balance', ar: 'الرصيد', money: true },
  { key: 'created_by', en: 'Created by', ar: 'أنشأه', optional: true },
  { key: 'notes', en: 'Notes', ar: 'ملاحظات', optional: true },
];
const DEFAULT_STATEMENT_COLUMNS = STATEMENT_COLUMNS.filter(c => !c.optional).map(c => c.key);

const ENTRY_KINDS = {
  manual: ['Journal', 'قيد يومية'], manual_journal: ['Journal', 'قيد يومية'], manual_journal_reversal: ['Journal reversal', 'عكس قيد'],
  receipt: ['Payment voucher', 'سند صرف'], catch_receipt: ['Receipt voucher', 'سند قبض'], sales: ['Sales invoice', 'فاتورة مبيعات'],
  purchases: ['Purchase invoice', 'فاتورة مشتريات'], return_sales: ['Sales return', 'مرتجع مبيعات'], return_purchases: ['Purchase return', 'مرتجع مشتريات'],
  stock_exchange_orders: ['Stock issue', 'صرف مخزون'], stock_supply_orders: ['Stock receipt', 'توريد مخزون'], transfers: ['Transfer', 'تحويل'],
  open_dailymove: ['Year opening', 'قيد افتتاحي'], invoice: ['Sales invoice', 'فاتورة مبيعات'], invoice_reversal: ['Sales invoice reversal', 'عكس فاتورة مبيعات'],
  bill: ['Purchase invoice', 'فاتورة مشتريات'], bill_reversal: ['Purchase invoice reversal', 'عكس فاتورة مشتريات'], payment: ['Voucher', 'سند'],
  payment_reversal: ['Voucher reversal', 'عكس سند'], expense: ['Expense', 'مصروف'], expense_reversal: ['Expense reversal', 'عكس مصروف'],
  transfer: ['Transfer', 'تحويل'], transfer_reversal: ['Transfer reversal', 'عكس تحويل'], refund: ['Refund', 'استرداد'],
  invoice_credit_note: ['Credit note', 'إشعار دائن'], invoice_debit_note: ['Debit note', 'إشعار مدين'],
  bill_credit_note: ['Supplier credit note', 'إشعار دائن مورد'], bill_debit_note: ['Supplier debit note', 'إشعار مدين مورد'],
  opening_balance: ['Opening balance', 'رصيد افتتاحي'], opening_balance_reversal: ['Opening balance reversal', 'عكس رصيد افتتاحي'],
};
const kindLabel = (kind, lang = 'en') => { const k = ENTRY_KINDS[kind]; return k ? k[lang === 'ar' ? 1 : 0] : String(kind || ''); };

/* The value a statement column shows (text), used by filters, sorting and exports. */
function cellText(row, key, lang = 'en') {
  switch (key) {
    case 'entry_kind': return row.reset
      ? (row.entry_kind === 'opening_balance' ? (lang === 'ar' ? 'رصيد افتتاحي (يعيد الرصيد)' : 'Opening balance (restates the balance)') : (lang === 'ar' ? 'قيد افتتاحي (يعيد الرصيد)' : 'Year opening (restates the balance)'))
      : kindLabel(row.entry_kind, lang);
    case 'cost_center': return [row.cost_center_number, row.cost_center_name].filter(Boolean).join(' ');
    case 'account': return [row.account_code, row.account_name].filter(Boolean).join(' ');
    case 'entry_time': return row.entry_time ? String(row.entry_time).replace('T', ' ').slice(0, 16) : '';
    case 'branch_name': return row.branch_name || row.branch_id || '';
    default: return row[key] == null ? '' : String(row[key]);
  }
}

/* Filters (column -> text contained, case and diacritics ignored), sort ({ key, dir }), then a page. Totals are given
   twice: for the page and for every filtered row. The running balance stays the one the database computed in date
   order; a year-opening row is not movement and is left out of both totals. */
function statementView(rows, { filters = {}, sort = null, page = 1, pageSize = 100, lang = 'en' } = {}) {
  const active = Object.entries(filters).filter(([, v]) => String(v || '').trim() !== '');
  let out = rows.filter(row => active.every(([key, v]) => normalizeText(cellText(row, key, lang)).includes(normalizeText(v))));
  if (sort && sort.key) {
    const money = STATEMENT_COLUMNS.find(c => c.key === sort.key && c.money) || ['expense', 'income', 'running'].includes(sort.key);
    const dir = sort.dir === 'desc' ? -1 : 1;
    out = [...out].sort((a, b) => {
      const x = money ? toUnits(a[sort.key]) : cellText(a, sort.key, lang);
      const y = money ? toUnits(b[sort.key]) : cellText(b, sort.key, lang);
      return ((x < y ? -1 : x > y ? 1 : 0) * dir) || ((a.seq || 0) - (b.seq || 0));
    });
  }
  const size = Math.max(1, Math.min(Number(pageSize) || 100, 50000));
  const pages = Math.max(1, Math.ceil(out.length / size));
  const current = Math.min(Math.max(1, Number(page) || 1), pages);
  const pageRows = out.slice((current - 1) * size, current * size);
  const totals = list => {
    const movement = list.filter(r => !r.reset);
    return { debit: fromUnits(sumUnits(movement.map(r => r.debit))), credit: fromUnits(sumUnits(movement.map(r => r.credit))),
             expense: fromUnits(sumUnits(movement.map(r => r.expense))), income: fromUnits(sumUnits(movement.map(r => r.income))), rows: list.length };
  };
  return { rows: pageRows, page: current, pages, pageSize: size, total: out.length, pageTotals: totals(pageRows), filteredTotals: totals(out) };
}

/* Fiscal years offered by the statement: calendar years from the first ledger date to this year (SmartLife's years
   are calendar years since 2025; 2024 ran from its opening on 2024-09-30). */
function fiscalYears(firstDate, today) {
  const start = Number(String(firstDate || today).slice(0, 4));
  const end = Number(String(today).slice(0, 4));
  const out = [];
  for (let y = end; y >= Math.min(start, end); y--) out.push({ year: y, from: `${y}-01-01`, to: `${y}-12-31` });
  return out;
}

/* ---------- payloads ---------- */
/* Trimmed text, or null when empty. A value longer than allowed is refused (code), never cut: a cut number or name
   would save something other than what was typed. */
function cleanText(v, max, code = 'FIELD_TOO_LONG') {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const t = String(v).trim();
  if (t.length > max) throw errorOf(code);
  return t === '' ? null : t;
}
const TOO_LONG = { account_code: 'ACCOUNT_CODE_INVALID', name: 'ACCOUNT_NAME_TOO_LONG', name_ar: 'ACCOUNT_NAME_TOO_LONG', description: 'DESCRIPTION_TOO_LONG', reason: 'REASON_TOO_LONG' };
const CC_TOO_LONG = { code: 'COST_CENTER_CODE_INVALID', name: 'COST_CENTER_NAME_REQUIRED', name_ar: 'COST_CENTER_NAME_REQUIRED', description: 'DESCRIPTION_TOO_LONG' };

/* An account form -> the payload acc_ledger_save_account takes. Unknown fields are dropped. */
function accountPayload(body = {}) {
  const out = {};
  const text = { account_code: 40, name: 200, name_ar: 200, branch_id: 20, currency: 3, description: 1000, reason: 500, expected_updated_at: 40 };
  for (const [k, max] of Object.entries(text)) if (body[k] !== undefined) out[k] = cleanText(body[k], max, TOO_LONG[k]);
  if (body.account_type !== undefined) {
    if (body.account_type !== null && body.account_type !== '' && !ACCOUNT_TYPES.includes(body.account_type)) throw errorOf('INVALID_ACCOUNT_TYPE');
    out.account_type = body.account_type || null;
  }
  if (body.parent_id !== undefined) {
    if (body.parent_id && !isUuid(body.parent_id)) throw errorOf('PARENT_NOT_FOUND');
    out.parent_id = body.parent_id || null;
  }
  for (const k of ['is_active', 'is_postable', 'admin_correction', 'map_history']) {
    if (body[k] !== undefined) { if (typeof body[k] !== 'boolean') throw errorOf('INVALID_PATCH'); out[k] = body[k]; }
  }
  if (out.currency) out.currency = out.currency.toUpperCase();
  return out;
}

/* Journal lines typed in a form (strings) -> numbers with two decimals; refuses three decimals instead of rounding. */
function journalLines(lines) {
  if (!Array.isArray(lines)) throw errorOf('NO_LINES');
  return lines.filter(l => l && (l.account_id || l.debit || l.credit)).map(l => {
    if (!isUuid(l.account_id)) throw errorOf('INVALID_VOUCHER_LINE');
    const amount = v => { const t = String(v ?? '').trim(); if (t === '') return 0; if (!/^\d{1,13}(\.\d{1,2})?$/.test(t)) throw errorOf('INVALID_AMOUNT'); return Number(t); };
    const debit = amount(l.debit); const credit = amount(l.credit);
    if ((debit > 0) === (credit > 0)) throw errorOf('INVALID_VOUCHER_LINE');
    /* a cost centre that was given must be a real id: a malformed one is refused, never dropped */
    const given = l.cost_center_id !== undefined && l.cost_center_id !== null && l.cost_center_id !== '';
    if (given && !isUuid(l.cost_center_id)) throw errorOf('COST_CENTER_NOT_FOUND');   // false, 0, objects and malformed text are refused, never dropped
    return { account_id: l.account_id, debit, credit, description: cleanText(l.description, 300) || null, cost_center_id: given ? l.cost_center_id : null };
  });
}
function recurringPayload(body = {}) {
  if (!FREQUENCIES.includes(body.frequency)) throw errorOf('INVALID_FREQUENCY');
  if (!isIsoDate(body.start_date) || (body.end_date && !isIsoDate(body.end_date))) throw errorOf('INVALID_DATE_RANGE');
  const lines = journalLines(body.lines);
  const dr = sumUnits(lines.map(l => l.debit)); const cr = sumUnits(lines.map(l => l.credit));
  if (lines.length < 2) throw errorOf('NO_LINES');
  if (dr !== cr) throw errorOf('UNBALANCED_JOURNAL');
  const interval = Number(body.interval_count || 1);
  if (!Number.isInteger(interval) || interval < 1 || interval > 12) throw errorOf('INVALID_FREQUENCY');
  const max = body.max_runs === '' || body.max_runs == null ? null : Number(body.max_runs);
  if (max !== null && (!Number.isInteger(max) || max < 1 || max > 1000)) throw errorOf('INVALID_PATCH');
  if (!cleanText(body.name, 120)) throw errorOf('NAME_REQUIRED');
  return { id: isUuid(body.id) ? body.id : undefined, expected_version: body.expected_version, name: cleanText(body.name, 120),
           description: cleanText(body.description, 500) || null, reference: cleanText(body.reference, 120) || null,
           frequency: body.frequency, interval_count: interval, start_date: body.start_date, end_date: body.end_date || null, max_runs: max, lines };
}
function costCenterPayload(body = {}) {
  const out = {};
  const text = { code: 40, name: 200, name_ar: 200, branch_id: 20, description: 1000, expected_updated_at: 40, reason: 500 };
  for (const [k, max] of Object.entries(text)) if (body[k] !== undefined) out[k] = cleanText(body[k], max, CC_TOO_LONG[k] || (k === 'reason' ? 'REASON_TOO_LONG' : undefined));
  if (body.map_history !== undefined) { if (typeof body.map_history !== 'boolean') throw errorOf('INVALID_PATCH'); out.map_history = body.map_history; }
  if (body.cc_type !== undefined) { if (body.cc_type && !COST_CENTER_TYPES.includes(body.cc_type)) throw errorOf('INVALID_PATCH'); out.cc_type = body.cc_type || 'other'; }
  if (body.parent_id !== undefined) { if (body.parent_id && !isUuid(body.parent_id)) throw errorOf('PARENT_NOT_FOUND'); out.parent_id = body.parent_id || null; }
  return out;
}

/* Where a statement row or a journal line leads. */
const entryHref = (src, key) => `/journal-entries/ledger/${src === 'native' ? 'native' : 'imported'}/${encodeURIComponent(key)}`;
const statementHref = (code, extra = {}) => {
  const q = new URLSearchParams({ account: code, ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v)) });
  return `/chart-of-accounts/statement?${q}`;
};
/* The document behind an entry, as acc_report_entry (v23) names it. */
function documentHref(doc) {
  if (!doc) return null;
  if (doc.kind === 'invoice' && doc.id) return `/invoices/${doc.id}`;
  if (doc.kind === 'bill' && doc.id) return `/bills/${doc.id}`;
  if (doc.kind === 'imported' && doc.external_id) return doc.record_type === 'sales_invoice' ? `/smartlife/sales-invoices/${encodeURIComponent(doc.external_id)}/print` : `/smartlife/purchases/${encodeURIComponent(doc.external_id)}/print`;
  return null;
}

module.exports = {
  ACCOUNT_TYPES, COST_CENTER_TYPES, FREQUENCIES, ERRORS, LedgerError, errorOf, mapDbError, isUuid, isIsoDate,
  toUnits, fromUnits, sumUnits, formatAmount, buildTree, accountFigures, visibleRows, expandToLevel, expandAll, normalizeText,
  searchTree, filteredRows, keepSet, STATEMENT_COLUMNS, DEFAULT_STATEMENT_COLUMNS, ENTRY_KINDS, kindLabel, cellText, statementView,
  fiscalYears, accountPayload, journalLines, recurringPayload, costCenterPayload, entryHref, statementHref, documentHref,
};

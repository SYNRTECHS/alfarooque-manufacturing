'use strict';

/* Receipt and payment vouchers (supabase/acc-schema-v25-vouchers-journals.sql): the rules the server applies before
   and after the database functions. Pure: no database, no React, so the routes, the pages and the tests share it.

   What lives here
     KINDS            per voucher kind: permission module, API and page paths, party side, titles.
     cleanPayload     the request body reduced to the keys acc_save_voucher reads. Status, number, version, journal,
                      payment row, party type and tax are never taken from the caller: the database derives them.
     ERRORS           every ACC:* code the voucher functions raise -> HTTP status, English and Arabic wording.
     mapDatabaseError a database error -> VoucherError (or null: then the caller logs it and answers a generic 500).
     printVoucher     a posted voucher in the shape components/PaymentVoucher.js prints.

   Kinds as built here (cfg.shape decides the request shape):
     receipt, payment  'party'    from a customer / to a supplier, against documents or an advance, or against accounts.
     expense           'expense'  account lines (expense or asset accounts) with an optional tax code each; the input VAT
                                  needs the supplier's name, VAT number and invoice number before it can be posted.
     transfer          'transfer' money moved between two cash or bank accounts: from, to, amount; no lines.
     journal           'journal'  manual journal entry: two or more lines, each a debit or a credit, total debit = total
                                  credit. Receivables and payables are refused always; output VAT, input VAT and
                                  inventory only with Manage on Journal Entries (the route passes p_allow_control). */

const { parseAmount } = require('./voucherAmount');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EXTERNAL_ID = /^[\w.\-]{1,80}$/;
const MONEY = /^\d{1,13}(\.\d{1,2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_LINES = 200;

const KINDS = Object.freeze({
  receipt: Object.freeze({
    kind: 'receipt', module: 'receipts', api: '/api/receipts', page: '/receipts', partyType: 'customer', master: '/api/customers',
    masterModule: 'customers', lineSide: 'credit', docColumn: 'invoice_id', sourceType: 'sales_invoice', numberPrefix: 'RCPT-',
    title: { en: 'Receipt voucher', ar: 'سند قبض' }, plural: { en: 'Receipt Vouchers', ar: 'سندات القبض' },
    party: { en: 'Customer', ar: 'العميل' }, file: 'receipt-vouchers', shape: 'party', print: true,
    ui: {
      about: { en: 'Money received from customers, or against accounts, into a cash box or bank account. Kept in this application\'s books from the cutover date.', ar: 'المبالغ المقبوضة من العملاء أو مقابل حسابات في صندوق نقدية أو حساب بنكي. تُمسك في دفاتر هذا التطبيق اعتباراً من تاريخ الانتقال.' },
      add: { en: 'New receipt voucher', ar: 'سند قبض جديد' }, none: { en: 'No receipt vouchers yet.', ar: 'لا توجد سندات قبض بعد.' },
      partyColumn: { en: 'Received from', ar: 'استلمنا من' }, moneyRow: { en: 'Received into', ar: 'استُلم في' },
    },
  }),
  payment: Object.freeze({
    kind: 'payment', module: 'payments', api: '/api/payments', page: '/payments', partyType: 'supplier', master: '/api/suppliers',
    masterModule: 'suppliers', lineSide: 'debit', docColumn: 'bill_id', sourceType: 'purchase_invoice', numberPrefix: 'PAY-',
    title: { en: 'Payment voucher', ar: 'سند صرف' }, plural: { en: 'Payment Vouchers', ar: 'سندات الصرف' },
    party: { en: 'Supplier', ar: 'المورد' }, file: 'payment-vouchers', shape: 'party', print: true,
    ui: {
      about: { en: 'Money paid to suppliers, or against accounts, from a cash box or bank account. Kept in this application\'s books from the cutover date.', ar: 'المبالغ المدفوعة للموردين أو مقابل حسابات من صندوق نقدية أو حساب بنكي. تُمسك في دفاتر هذا التطبيق اعتباراً من تاريخ الانتقال.' },
      add: { en: 'New payment voucher', ar: 'سند صرف جديد' }, none: { en: 'No payment vouchers yet.', ar: 'لا توجد سندات صرف بعد.' },
      partyColumn: { en: 'Paid to', ar: 'صرفنا إلى' }, moneyRow: { en: 'Paid from', ar: 'صُرف من' },
    },
  }),
  expense: Object.freeze({
    kind: 'expense', module: 'expenses', api: '/api/expenses', page: '/expenses', partyType: 'supplier', master: '/api/suppliers',
    masterModule: 'suppliers', lineSide: 'debit', numberPrefix: 'EXP-',
    title: { en: 'Expense', ar: 'مصروف' }, plural: { en: 'Expenses', ar: 'المصروفات' },
    party: { en: 'Supplier', ar: 'المورد' }, file: 'expenses', shape: 'expense', print: true,
    ui: {
      about: { en: 'Expenses paid from a cash box or bank account, with input VAT where the supplier\'s tax invoice allows it. Kept in this application\'s books from the cutover date.', ar: 'المصروفات المدفوعة من صندوق نقدية أو حساب بنكي، مع ضريبة المدخلات حين تسمح بها فاتورة المورد الضريبية. تُمسك في دفاتر هذا التطبيق اعتباراً من تاريخ الانتقال.' },
      add: { en: 'New expense', ar: 'مصروف جديد' }, none: { en: 'No expenses yet.', ar: 'لا توجد مصروفات بعد.' },
      partyColumn: { en: 'Supplier', ar: 'المورد' }, moneyRow: { en: 'Paid from', ar: 'صُرف من' },
    },
  }),
  transfer: Object.freeze({
    kind: 'transfer', module: 'account-balances', api: '/api/banking/transfers', page: '/banking/transfers', numberPrefix: 'TRF-',
    title: { en: 'Transfer', ar: 'تحويل' }, plural: { en: 'Transfers', ar: 'التحويلات' }, file: 'transfers', shape: 'transfer', print: true,
    ui: {
      about: { en: 'Money moved between two cash boxes or bank accounts of the company. No customer, supplier or income is involved. Kept in this application\'s books from the cutover date.', ar: 'نقل الأموال بين صندوقين أو حسابين بنكيين للشركة. لا عميل ولا مورد ولا إيراد. تُمسك في دفاتر هذا التطبيق اعتباراً من تاريخ الانتقال.' },
      add: { en: 'New transfer', ar: 'تحويل جديد' }, none: { en: 'No transfers yet.', ar: 'لا توجد تحويلات بعد.' },
      partyColumn: null, moneyRow: { en: 'From', ar: 'من' },
    },
  }),
  journal: Object.freeze({
    kind: 'journal', module: 'journals', api: '/api/journal-entries', page: '/journal-entries', numberPrefix: 'JV-',
    title: { en: 'Journal entry', ar: 'قيد يومية' }, plural: { en: 'Journal Entries', ar: 'قيود اليومية' }, file: 'journal-entries', shape: 'journal', print: false,
    ui: {
      about: { en: 'Manual journal entries kept in this application\'s books: total debit equals total credit. Customer and supplier balances are never posted by hand; they come from documents and vouchers.', ar: 'قيود يومية يدوية في دفاتر هذا التطبيق: إجمالي المدين يساوي إجمالي الدائن. أرصدة العملاء والموردين لا تُرحَّل يدوياً أبداً؛ مصدرها المستندات والسندات.' },
      add: { en: 'New journal entry', ar: 'قيد يومية جديد' }, none: { en: 'No manual journal entries yet.', ar: 'لا توجد قيود يومية يدوية بعد.' },
      partyColumn: null, moneyRow: null,
    },
  }),
});

function kindConfig(kind) {
  const cfg = KINDS[kind];
  if (!cfg) throw new Error(`Unknown voucher kind: ${kind}`);
  return cfg;
}

const STATUSES = Object.freeze({
  Draft: { en: 'Draft', ar: 'مسودة', tone: 'neutral' },
  Posted: { en: 'Posted', ar: 'مرحّل', tone: 'emerald' },
  Reversed: { en: 'Reversed', ar: 'معكوس', tone: 'red' },
});

/* Code -> [HTTP status, English, Arabic]. The English text is what the API answers in `error`; the Arabic text is sent
   beside it in `error_ar` and is what the pages show in Arabic. Neither ever carries database wording. */
const ERRORS = Object.freeze({
  NOT_FOUND: [404, 'Voucher not found.', 'السند غير موجود.'],
  NOT_DRAFT: [409, 'Only a draft can be changed, posted or deleted. A posted voucher is corrected by reversing it.', 'يمكن تعديل المسودة أو ترحيلها أو حذفها فقط. السند المرحّل يُصحَّح بعكسه.'],
  NOT_REVERSIBLE: [409, 'Only a posted voucher can be reversed.', 'يمكن عكس السند المرحّل فقط.'],
  NOT_POSTED: [409, 'Only a posted voucher that is not reversed can be allocated.', 'يمكن تخصيص السند المرحّل غير المعكوس فقط.'],
  STALE_VERSION: [409, 'Someone else changed this voucher. Reload it and try again.', 'قام مستخدم آخر بتعديل هذا السند. أعد تحميله وحاول مجدداً.'],
  METHOD_ACCOUNT_MISMATCH: [409, 'This payment method goes through a different cash or bank account than the one chosen. Choose the matching account, or another method.', 'طريقة الدفع هذه تمر عبر حساب نقدية أو بنك مختلف عن المختار. اختر الحساب المطابق أو طريقة أخرى.'],
  METHOD_INACTIVE: [409, 'This payment method is inactive.', 'طريقة الدفع هذه غير نشطة.'],
  METHOD_NOT_FOUND: [404, 'This payment method was not found.', 'طريقة الدفع غير موجودة.'],
  METHOD_NOT_FOR_KIND: [409, 'A payment method can be set on receipt, payment and expense vouchers only.', 'تُحدَّد طريقة الدفع على سندات القبض والصرف والمصروفات فقط.'],
  APPROVAL_REQUIRED: [409, 'This voucher needs approval before it can be posted. An approver must approve it in Approvals.', 'يحتاج هذا السند إلى اعتماد قبل ترحيله. يجب أن يعتمده المعتمد من صفحة الاعتمادات.'],
  APPROVAL_SAME_PERSON: [409, 'The approval was given by the person who prepared this voucher. Another approver must approve it before it can be posted.', 'تم الاعتماد من نفس الشخص الذي أعدّ السند. يجب أن يعتمده معتمد آخر قبل الترحيل.'],
  VOUCHER_POSTING_DISABLED: [403, 'Posting vouchers is switched off. Save the voucher as a draft: it can be posted once posting is switched on in Accounting setup.', 'ترحيل السندات متوقف. احفظ السند كمسودة: يمكن ترحيله بعد تفعيل الترحيل في إعداد المحاسبة.'],
  NO_CUTOVER_DATE: [409, 'No cutover date is set. Vouchers are posted here only from the cutover date set in Accounting setup.', 'لم يُحدَّد تاريخ الانتقال. تُرحَّل السندات هنا فقط اعتباراً من تاريخ الانتقال المحدد في إعداد المحاسبة.'],
  DATE_BEFORE_CUTOVER: [409, 'The voucher date is before the cutover date. Money received or paid before the cutover belongs in SmartLife.', 'تاريخ السند قبل تاريخ الانتقال. المبالغ المقبوضة أو المدفوعة قبل الانتقال مكانها سمارت لايف.'],
  PERIOD_CLOSED: [409, 'This date falls in a closed accounting period. Choose a date in an open period, or have an administrator reopen the period.', 'هذا التاريخ داخل فترة محاسبية مقفلة. اختر تاريخاً في فترة مفتوحة أو اطلب من المسؤول إعادة فتحها.'],
  POSTING_ACCOUNT_MISSING: [409, 'A posting account is not configured in Accounting setup', 'حساب ترحيل غير محدد في إعداد المحاسبة'],
  MONEY_ACCOUNT_REQUIRED: [400, 'Choose the cash or bank account.', 'اختر حساب النقدية أو البنك.'],
  MONEY_ACCOUNT_INACTIVE: [409, 'This cash or bank account is switched off. Choose an active one.', 'حساب النقدية أو البنك هذا معطّل. اختر حساباً نشطاً.'],
  TRANSFER_ACCOUNTS_INVALID: [400, 'Choose two different, active cash or bank accounts.', 'اختر حسابين مختلفين ونشطين للنقدية أو البنك.'],
  PARTY_REQUIRED: [400, 'Choose or type the customer or supplier.', 'اختر العميل أو المورد أو اكتب اسمه.'],
  ALLOCATION_EXCEEDS_VOUCHER: [409, 'The amounts allocated to documents add up to more than the voucher amount.', 'مجموع المبالغ المخصصة للمستندات أكبر من مبلغ السند.'],
  INVALID_VOUCHER_LINE: [400, 'One of the lines is not valid. Each line needs one account and an amount above zero.', 'أحد الأسطر غير صالح. كل سطر يحتاج حساباً واحداً ومبلغاً أكبر من صفر.'],
  VOUCHER_TOTAL_MISMATCH: [409, 'The voucher amount does not equal the total of its lines.', 'مبلغ السند لا يساوي مجموع أسطره.'],
  TAX_NOT_ALLOWED: [400, 'VAT can only be entered on an expense.', 'تُدخل الضريبة على المصروفات فقط.'],
  EXPENSE_ACCOUNT_REQUIRED: [400, 'Choose an expense or asset account for every line.', 'اختر حساب مصروف أو أصل لكل سطر.'],
  EXPENSE_VAT_NEEDS_SUPPLIER: [400, 'Input VAT needs the supplier name, VAT number and invoice number.', 'ضريبة المدخلات تحتاج اسم المورد ورقمه الضريبي ورقم فاتورته.'],
  CONTROL_ACCOUNT_BLOCKED: [409, 'This account is a control account and cannot be posted to by hand', 'هذا حساب مراقبة ولا يمكن الترحيل إليه يدوياً'],
  MONEY_ACCOUNT_AS_LINE: [400, 'A cash or bank account cannot be a line here. Money between cash and bank accounts moves with a transfer.', 'لا يمكن أن يكون حساب النقدية أو البنك سطراً هنا. نقل الأموال بين حسابات النقدية والبنوك يتم بتحويل.'],
  USE_VOUCHER_REVERSAL: [409, 'This payment belongs to a voucher. Reverse it from the voucher, not from the document.', 'هذه الدفعة تابعة لسند. اعكسها من السند وليس من المستند.'],
  REVERSAL_DATE_INVALID: [400, 'The reversal date must be on or after the voucher date and the cutover date.', 'تاريخ العكس يجب ألا يسبق تاريخ السند ولا تاريخ الانتقال.'],
  INVALID_AMOUNT: [400, 'Enter an amount above zero with at most 2 decimals.', 'أدخل مبلغاً أكبر من صفر بخانتين عشريتين كحد أقصى.'],
  NO_LINES: [400, 'Add at least one line.', 'أضف سطراً واحداً على الأقل.'],
  NOT_PAYABLE: [409, 'A document on this voucher is not open: only a posted document with something left to pay can be allocated.', 'أحد المستندات في هذا السند غير مفتوح: يمكن التخصيص فقط لمستند مرحّل عليه مبلغ متبقٍ.'],
  OVERPAYMENT: [409, 'An allocated amount is more than what is still due on that document.', 'أحد المبالغ المخصصة أكبر من المتبقي على ذلك المستند.'],
  EXCEEDS_OPEN: [409, 'An allocated amount is more than what is still open on that imported document.', 'أحد المبالغ المخصصة أكبر من المفتوح على ذلك المستند المستورد.'],
  DIFFERENT_PARTY: [409, 'Every document on the voucher must belong to its customer or supplier.', 'يجب أن تكون كل مستندات السند للعميل أو المورد نفسه.'],
  INVALID_PAYMENT_TARGET: [400, 'A document on this voucher is not a document of this kind of voucher.', 'أحد المستندات لا يناسب هذا النوع من السندات.'],
  REASON_REQUIRED: [400, 'A reason is required.', 'السبب مطلوب.'],
  CREDIT_ALREADY_USED: [409, 'Credit that rests on this voucher has since been refunded or applied elsewhere. Reverse that refund or application first.', 'الرصيد الدائن الناتج عن هذا السند رُدّ أو طُبّق في مكان آخر. اعكس ذلك أولاً.'],
  DUPLICATE_LINE: [400, 'A document can appear only once on a voucher.', 'يظهر المستند مرة واحدة فقط في السند.'],
  IDEMPOTENCY_KEY_REQUIRED: [400, 'An Idempotency-Key header is required for this action.', 'مفتاح عدم التكرار مطلوب لهذا الإجراء.'],
  INVALID_IDEMPOTENCY_KEY: [400, 'The request key is too long (120 characters at most).', 'مفتاح الطلب طويل جداً (120 حرفاً كحد أقصى).'],
  VERSION_REQUIRED: [400, 'The version of the voucher is missing. Reload it and try again.', 'إصدار السند مفقود. أعد تحميله وحاول مجدداً.'],
  IDEMPOTENCY_KEY_REUSED: [409, 'This request key was already used for another request.', 'مفتاح الطلب هذا استُخدم لطلب آخر.'],
  INVALID_VOUCHER_KIND: [400, 'Unknown kind of voucher.', 'نوع سند غير معروف.'],
  INVALID_PATCH: [400, 'The request is not valid.', 'الطلب غير صالح.'],
  INVALID_INPUT: [400, 'One of the values is not valid (check dates and numbers).', 'إحدى القيم غير صالحة (راجع التواريخ والأرقام).'],
  UNKNOWN_TAX_CODE: [400, 'Unknown or inactive tax code.', 'رمز ضريبة غير معروف أو غير نشط.'],
  ACCOUNT_NOT_FOUND: [400, 'The account no longer exists.', 'الحساب لم يعد موجوداً.'],
  ACCOUNT_INACTIVE: [409, 'This account is inactive.', 'هذا الحساب غير نشط.'],
  ACCOUNT_NOT_POSTABLE: [409, 'This is a heading account. Choose an account that accepts postings.', 'هذا حساب رئيسي. اختر حساباً يقبل الترحيل.'],
  ACCOUNT_TYPE_MISSING: [409, 'This account has no type. Set its type in the chart of accounts first.', 'هذا الحساب بلا نوع. حدّد نوعه في دليل الحسابات أولاً.'],
  ACCOUNT_TYPE_NOT_PLAUSIBLE: [409, 'This account type cannot hold cash or bank money. Choose an asset account.', 'نوع هذا الحساب لا يناسب النقدية أو البنك. اختر حساب أصول.'],
  MONEY_ACCOUNT_NAME_REQUIRED: [400, 'Enter the name of the cash or bank account (120 characters at most).', 'أدخل اسم حساب النقدية أو البنك (120 حرفاً كحد أقصى).'],
  INVALID_MONEY_ACCOUNT_KIND: [400, 'Choose cash or bank.', 'اختر نقدية أو بنك.'],
  ACCOUNT_ALREADY_MAPPED: [409, 'This chart account already belongs to another cash or bank account.', 'حساب الدليل هذا مرتبط بحساب نقدية أو بنك آخر.'],
  MONEY_ACCOUNT_IN_USE: [409, 'Vouchers were already posted through this cash or bank account, so its chart account cannot change.', 'رُحّلت سندات عبر هذا الحساب، فلا يمكن تغيير حساب الدليل المرتبط به.'],
  NO_CUTOVER: [409, 'No cutover date is set.', 'لم يُحدَّد تاريخ الانتقال.'],
  SOURCE_NOT_BEFORE_CUTOVER: [409, 'An imported document on this voucher is dated on or after the cutover date, so it cannot be settled here.', 'أحد المستندات المستوردة مؤرخ في تاريخ الانتقال أو بعده، فلا يمكن تسويته هنا.'],
  SOURCE_ALREADY_SETTLED: [409, 'An imported document on this voucher is already settled in SmartLife.', 'أحد المستندات المستوردة مسدد بالفعل في سمارت لايف.'],
  NOTHING_OPEN: [409, 'Nothing is open on an imported document of this voucher.', 'لا يوجد مبلغ مفتوح على أحد المستندات المستوردة.'],
  OVER_SETTLED: [409, 'The balance of an imported document changed in SmartLife and is now less than what was recorded here. Review it first.', 'تغيّر رصيد أحد المستندات المستوردة في سمارت لايف وأصبح أقل مما سُجّل هنا. راجعه أولاً.'],
  /* Raised here, not by the database. */
  INVALID_ID: [404, 'Voucher not found.', 'السند غير موجود.'],
  TOO_MANY_LINES: [400, `A voucher can have at most ${MAX_LINES} lines.`, `يمكن أن يحتوي السند على ${MAX_LINES} سطراً كحد أقصى.`],
  TEXT_TOO_LONG: [400, 'One of the texts is too long.', 'أحد النصوص طويل جداً.'],
  INVALID_DATE: [400, 'Enter a valid date.', 'أدخل تاريخاً صحيحاً.'],
  NO_VOUCHER_YET: [409, 'A draft has no voucher to print yet: it gets its number when it is posted.', 'المسودة ليس لها سند للطباعة بعد: يُخصَّص الرقم عند الترحيل.'],
  NOT_INSTALLED: [503, 'Vouchers are not available yet: the database update for vouchers (v25) has not been applied.', 'السندات غير متاحة بعد: لم يُطبَّق تحديث قاعدة البيانات الخاص بالسندات (v25).'],
  REFUSED: [409, 'The request was refused by an accounting rule.', 'رُفض الطلب بموجب قاعدة محاسبية.'],
  SERVER_ERROR: [500, 'The request could not be completed. Please try again.', 'تعذر إتمام الطلب. حاول مجدداً.'],
});

/* What the key of a refused control account is called on screen. */
const CONTROL_LABELS = Object.freeze({
  receivables: ['receivables', 'الذمم المدينة'], payables: ['payables', 'الذمم الدائنة'], output_vat: ['output VAT', 'ضريبة المخرجات'],
  input_vat: ['input VAT', 'ضريبة المدخلات'], inventory: ['inventory', 'المخزون'], sales: ['sales', 'المبيعات'], purchases: ['purchases', 'المشتريات'],
  cash: ['cash', 'النقدية'], bank: ['bank', 'البنك'], money_account: ['a cash or bank account', 'حساب نقدية أو بنك'], money: ['cash or bank', 'النقدية أو البنك'],
});

class VoucherError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'VoucherError';
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/* Only these detail values (what a database code carries after its colon) may appear in a message or in the JSON:
   own keys of CONTROL_LABELS. Anything else the database sends there is dropped, never echoed. */
const knownDetail = detail => (typeof detail === 'string' && Object.prototype.hasOwnProperty.call(CONTROL_LABELS, detail) ? detail : null);

/* English or Arabic wording of a code, with an allowlisted detail. */
function messageFor(code, lang = 'en', detail) {
  const hit = ERRORS[code] || ERRORS.REFUSED;
  const text = lang === 'ar' ? hit[2] : hit[1];
  const known = knownDetail(detail);
  if (!known) return text;
  return `${text} (${CONTROL_LABELS[known][lang === 'ar' ? 1 : 0]}).`;
}

function fail(code, detail) {
  const hit = ERRORS[code] || ERRORS.REFUSED;
  const known = knownDetail(detail);
  return new VoucherError(hit[0], code, messageFor(code, 'en', known), { error_ar: messageFor(code, 'ar', known), ...(known ? { detail: known } : {}) });
}

/* A database error -> VoucherError, or null when it is something unexpected (the caller logs that and answers 500). */
function mapDatabaseError(error) {
  const text = String((error && error.message) || '');
  const code = String((error && error.code) || '');
  const match = /ACC:([A-Z_]+)(?::([a-z_]+))?/.exec(text);
  if (match) return ERRORS[match[1]] ? fail(match[1], match[2]) : fail('REFUSED');
  /* The v25 tables or functions are missing: the migration has not been applied to this database yet. */
  if (['42P01', '42883', '42703', 'PGRST202', 'PGRST205', 'PGRST204'].includes(code)
      || /relation .* does not exist|function .* does not exist|column .* does not exist|could not find the (function|table)|schema cache/i.test(text)) {
    return fail('NOT_INSTALLED');
  }
  if (code === '22P02' || code === '22007' || code === '22008' || /invalid input syntax|date\/time field value out of range/i.test(text)) return fail('INVALID_INPUT');
  return null;
}

/* ------------------------------------------------------------------ request cleaning */

const text = (value, max) => {
  if (value === undefined || value === null) return undefined;
  const s = String(value).trim();
  if (s.length > max) throw fail('TEXT_TOO_LONG');
  return s;
};
/* lib/voucherAmount.js: the parser the page uses too. Commas only in valid thousands groups; never repaired. */
const amountOf = value => {
  if (value === undefined || value === null || value === '') return undefined;
  const s = parseAmount(value);
  if (s === null || Number(s) <= 0) throw fail('INVALID_AMOUNT');
  return s;
};
const uuidOf = (value, code) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (!UUID.test(String(value))) throw fail(code);
  return String(value);
};
const dateOf = value => {
  if (value === undefined || value === null || value === '') return undefined;
  const s = String(value).trim();
  if (!DATE.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) throw fail('INVALID_DATE');
  return s;
};

/* One allocation of a party voucher: exactly one document of this kind's side, and an amount. */
function cleanAllocation(cfg, line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) throw fail('INVALID_VOUCHER_LINE');
  const amount = amountOf(line.amount);
  if (!amount) throw fail('INVALID_AMOUNT');
  const native = line[cfg.docColumn];
  const other = cfg.docColumn === 'invoice_id' ? line.bill_id : line.invoice_id;
  const external = line.source_external_id;
  if (other || (native && external)) throw fail('INVALID_PAYMENT_TARGET');
  if (native) return { line_type: 'allocation', [cfg.docColumn]: uuidOf(native, 'INVALID_PAYMENT_TARGET'), amount };
  if (!external || !EXTERNAL_ID.test(String(external).trim()) || (line.source_record_type && line.source_record_type !== cfg.sourceType)) throw fail('INVALID_PAYMENT_TARGET');
  return { line_type: 'allocation', source_record_type: cfg.sourceType, source_external_id: String(external).trim(), amount };
}

/* One account line of a receipt (credits the account) or a payment (debits it). The page sends `amount`; a caller that
   sends the side itself may, but never the other side. */
function cleanAccountLine(cfg, line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) throw fail('INVALID_VOUCHER_LINE');
  const otherSide = cfg.lineSide === 'credit' ? 'debit' : 'credit';
  if (line[otherSide] !== undefined && line[otherSide] !== null && line[otherSide] !== '' && Number(line[otherSide]) !== 0) throw fail('INVALID_VOUCHER_LINE');
  const amount = amountOf(line.amount !== undefined && line.amount !== '' ? line.amount : line[cfg.lineSide]);
  if (!amount) throw fail('INVALID_AMOUNT');
  const account = uuidOf(line.account_id, 'INVALID_VOUCHER_LINE');
  if (!account) throw fail('INVALID_VOUCHER_LINE');
  const out = { line_type: 'account', account_id: account, [cfg.lineSide]: amount };
  const description = text(line.description, 300);
  if (description) out.description = description;
  return out;
}

/* One line of an expense: an expense or asset account, the net amount (debit), an optional tax code. The tax itself is
   computed by the database from the code's rate; it is never taken from the caller. */
function cleanExpenseLine(line) {
  const out = cleanAccountLine(KINDS.expense, line);
  const code = uuidOf(line.tax_code_id, 'UNKNOWN_TAX_CODE');
  if (code) out.tax_code_id = code;
  return out;
}

/* An expense: no counterpart, no amount (net + VAT is computed by the database), supplier details optional on a draft. */
function cleanExpense(b) {
  const payload = { kind: 'expense' };
  const date = dateOf(b.voucher_date); if (date) payload.voucher_date = date;
  const money = uuidOf(b.money_account_id, 'MONEY_ACCOUNT_REQUIRED'); if (money) payload.money_account_id = money;
  const party = text(b.party_name, 200); if (party) payload.party_name = party;
  const vat = text(b.party_vat_number, 30); if (vat) payload.party_vat_number = vat;
  const invoice = text(b.supplier_invoice_number, 60); if (invoice) payload.supplier_invoice_number = invoice;
  const reference = text(b.reference, 120); if (reference) payload.reference = reference;
  const notes = text(b.notes, 2000); if (notes) payload.notes = notes;
  const lines = b.lines === undefined || b.lines === null ? [] : b.lines;
  if (!Array.isArray(lines)) throw fail('INVALID_VOUCHER_LINE');
  if (lines.length > MAX_LINES) throw fail('TOO_MANY_LINES');
  if (lines.length === 0) throw fail('NO_LINES');
  payload.lines = lines.map(cleanExpenseLine);
  return payload;
}

/* A transfer: from, to, amount, no lines and no party. The two accounts must differ (the database checks again). */
function cleanTransfer(b) {
  const payload = { kind: 'transfer', lines: [] };
  const date = dateOf(b.voucher_date); if (date) payload.voucher_date = date;
  const amount = amountOf(b.amount);
  if (!amount) throw fail('INVALID_AMOUNT');
  payload.amount = amount;
  const from = uuidOf(b.money_account_id, 'MONEY_ACCOUNT_REQUIRED'); if (from) payload.money_account_id = from;
  const to = uuidOf(b.to_money_account_id, 'TRANSFER_ACCOUNTS_INVALID'); if (to) payload.to_money_account_id = to;
  if (from && to && from === to) throw fail('TRANSFER_ACCOUNTS_INVALID');
  const reference = text(b.reference, 120); if (reference) payload.reference = reference;
  const notes = text(b.notes, 2000); if (notes) payload.notes = notes;
  if (Array.isArray(b.lines) && b.lines.length) throw fail('INVALID_VOUCHER_LINE');
  return payload;
}

/* One line of a manual journal: one account, a debit or a credit (exactly one of them above zero), a description. */
function cleanJournalLine(line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) throw fail('INVALID_VOUCHER_LINE');
  const account = uuidOf(line.account_id, 'INVALID_VOUCHER_LINE');
  if (!account) throw fail('INVALID_VOUCHER_LINE');
  const side = value => {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const s = parseAmount(value);
    if (s === null) throw fail('INVALID_AMOUNT');
    return Number(s) === 0 ? null : s;
  };
  const debit = side(line.debit);
  const credit = side(line.credit);
  if (!debit === !credit) throw fail('INVALID_VOUCHER_LINE');
  const out = { line_type: 'account', account_id: account, debit: debit || '0', credit: credit || '0' };
  const description = text(line.description, 300);
  if (description) out.description = description;
  return out;
}

/* A manual journal: date, reference, notes and its lines. No amount (the database takes the total debit), no party,
   no cash or bank account. Balance is checked when it is posted; a draft may be saved unbalanced. */
function cleanJournal(b) {
  const payload = { kind: 'journal' };
  const date = dateOf(b.voucher_date); if (date) payload.voucher_date = date;
  const reference = text(b.reference, 120); if (reference) payload.reference = reference;
  const notes = text(b.notes, 2000); if (notes) payload.notes = notes;
  const lines = b.lines === undefined || b.lines === null ? [] : b.lines;
  if (!Array.isArray(lines)) throw fail('INVALID_VOUCHER_LINE');
  if (lines.length > MAX_LINES) throw fail('TOO_MANY_LINES');
  if (lines.length === 0) throw fail('NO_LINES');
  payload.lines = lines.map(cleanJournalLine);
  return payload;
}

/* The body of a create or update request -> the payload of acc_save_voucher. Only these keys pass. */
function cleanPayload(kind, body) {
  const cfg = kindConfig(kind);
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (cfg.shape === 'expense') return cleanExpense(b);
  if (cfg.shape === 'transfer') return cleanTransfer(b);
  if (cfg.shape === 'journal') return cleanJournal(b);
  const counterpart = b.counterpart === 'account' ? 'account' : 'party';
  const payload = { kind: cfg.kind, counterpart };
  const date = dateOf(b.voucher_date); if (date) payload.voucher_date = date;
  const amount = amountOf(b.amount); if (amount) payload.amount = amount;
  const money = uuidOf(b.money_account_id, 'MONEY_ACCOUNT_REQUIRED'); if (money) payload.money_account_id = money;
  const party = text(b.party_name, 200); if (party) payload.party_name = party;
  const ref = text(b.party_ref, 100); if (ref) payload.party_ref = ref;
  const vat = text(b.party_vat_number, 30); if (vat) payload.party_vat_number = vat;
  const reference = text(b.reference, 120); if (reference) payload.reference = reference;
  const notes = text(b.notes, 2000); if (notes) payload.notes = notes;
  const lines = b.lines === undefined || b.lines === null ? [] : b.lines;
  if (!Array.isArray(lines)) throw fail('INVALID_VOUCHER_LINE');
  if (lines.length > MAX_LINES) throw fail('TOO_MANY_LINES');
  payload.lines = lines.map(line => (counterpart === 'party' ? cleanAllocation(cfg, line) : cleanAccountLine(cfg, line)));
  if (counterpart === 'party' && !party) throw fail('PARTY_REQUIRED');
  if (counterpart === 'account' && payload.lines.length === 0) throw fail('NO_LINES');
  return payload;
}

/* Later allocation of a posted voucher's advance. */
function cleanAllocations(kind, body) {
  const cfg = kindConfig(kind);
  if (cfg.shape !== 'party') throw fail('INVALID_PAYMENT_TARGET');
  const list = body && Array.isArray(body.allocations) ? body.allocations : null;
  if (!list || list.length === 0) throw fail('NO_LINES');
  if (list.length > MAX_LINES) throw fail('TOO_MANY_LINES');
  return list.map(line => {
    const { line_type: _type, ...rest } = cleanAllocation(cfg, line);
    return rest;
  });
}

/* The request key of a create or an allocation. A key over 120 characters is refused, never cut: two long keys with the
   same first 120 characters would otherwise be one request. */
function requestKey(headerKey, body) {
  const key = String(headerKey || (body && body.idempotency_key) || '').trim();
  if (!key) return undefined;
  if (key.length > 120) throw fail('INVALID_IDEMPOTENCY_KEY');
  return key;
}
/* The version a change was made against: a non-negative integer, as a number or digits. Anything else (true, 3.5,
   1e2, '') is null, and the caller refuses the request. */
function versionOf(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^\d{1,9}$/.test(value.trim())) return Number(value.trim());
  return null;
}

/* ------------------------------------------------------------------ list filters */

function listFilters(searchParams) {
  const get = key => (searchParams && typeof searchParams.get === 'function' ? searchParams.get(key) : null);
  const page = Math.max(1, Math.min(10000, parseInt(get('page'), 10) || 1));
  const size = parseInt(get('pageSize'), 10);
  const pageSize = [25, 50, 100, 500].includes(size) ? size : 25;
  const status = STATUSES[get('status')] ? get('status') : null;
  const safeDate = value => (value && DATE.test(value) ? value : null);
  const q = String(get('q') || '').trim().slice(0, 100);
  return { page, pageSize, status, from: safeDate(get('from')), to: safeDate(get('to')), q };
}

/* ------------------------------------------------------------------ capabilities */

/* What the pages may offer. The database decides again on every call; this only avoids offering a button that the
   switch would refuse anyway. */
function capabilitiesFrom(settings, postingKeys) {
  const keys = new Set(postingKeys || []);
  return {
    installed: true,
    postingEnabled: !!(settings && settings.native_voucher_posting_enabled),
    cutoverDate: (settings && settings.cutover_date) || null,
    controlAccounts: { receivables: keys.has('receivables'), payables: keys.has('payables') },
  };
}

/* ------------------------------------------------------------------ print */

const toH = value => Math.round((Number(value) || 0) * 100);
const fromH = h => ((h === 0 ? 0 : h) / 100).toFixed(2);
const dateOnly = value => (value ? String(value).slice(0, 10) : null);

const DESCRIPTIONS = Object.freeze({
  'receipt:party': { en: 'Received from the customer', ar: 'مقبوض من العميل' },
  'payment:party': { en: 'Paid to the supplier', ar: 'مدفوع للمورد' },
  'receipt:account': { en: 'Received against the accounts below', ar: 'مقبوض مقابل الحسابات أدناه' },
  'payment:account': { en: 'Paid against the accounts below', ar: 'مدفوع مقابل الحسابات أدناه' },
  'expense:': { en: 'Paid for the expenses below', ar: 'مدفوع مقابل المصروفات أدناه' },
  'transfer:': { en: 'Moved between two cash or bank accounts of the company', ar: 'نُقل بين حسابين للنقدية أو البنك للشركة' },
});
const PRINT_TITLES = Object.freeze({
  receipt: { en: 'Receipt Voucher', ar: 'سند قبض' }, payment: { en: 'Payment Voucher', ar: 'سند صرف' },
  expense: { en: 'Expense Voucher', ar: 'سند مصروف' }, transfer: { en: 'Transfer Voucher', ar: 'سند تحويل' },
});

/* Pure. A posted or reversed voucher (acc_voucher_doc) as components/PaymentVoucher.js prints it.
   extras: lines (allocation lines, lib/paymentVoucher.js allocationLine), account (the chart account of the cash or
   bank account), recordedBy, reversalJournal ({ entry_date }). A draft has no number and no voucher. */
function printVoucher(doc, { lines = [], account = null, recordedBy = null, reversalJournal = null, journal = null } = {}) {
  if (!doc || !doc.voucher) throw fail('NOT_FOUND');
  const v = doc.voucher;
  const cfg = kindConfig(v.kind);
  if (v.status === 'Draft') throw fail('NO_VOUCHER_YET');
  const receipt = cfg.kind === 'receipt';
  const party = v.counterpart === 'party';
  const amount = fromH(toH(v.amount));
  const reversed = v.status === 'Reversed';
  const accountRows = (doc.lines || []).filter(l => l.line_type === 'account');
  const accountLines = party ? [] : accountRows.map(l => ({
    code: l.account_code || null, name: l.account_name || null, name_ar: l.account_name_ar || null, description: l.description || null,
    amount: fromH(toH(receipt ? l.credit : l.debit)),
  }));
  /* An expense prints its input VAT as one more line, so the lines add up to the amount paid. */
  const taxH = cfg.shape === 'expense' ? accountRows.reduce((sum, l) => sum + toH(l.tax_amount), 0) : 0;
  /* A transfer prints its two accounts: the one money left and the one it went to. */
  if (cfg.shape === 'transfer') {
    const name = m => (m ? m.name || null : null);
    accountLines.push(
      { code: null, name: `From: ${name(doc.money_account) || '—'}`, name_ar: `من: ${(doc.money_account && (doc.money_account.name_ar || doc.money_account.name)) || '—'}`, description: null, amount },
      { code: null, name: `To: ${name(doc.to_money_account) || '—'}`, name_ar: `إلى: ${(doc.to_money_account && (doc.to_money_account.name_ar || doc.to_money_account.name)) || '—'}`, description: null, amount });
  }
  if (taxH > 0) accountLines.push({ code: null, name: 'Input VAT', name_ar: 'ضريبة المدخلات', description: v.supplier_invoice_number ? `Invoice ${v.supplier_invoice_number}` : null, amount: fromH(taxH) });
  const money = doc.money_account || null;
  return {
    id: v.id,
    voucher_id: v.id,
    number: v.voucher_number || null,
    type: receipt ? 'receipt' : 'payment',
    kind: cfg.shape === 'party' ? `${cfg.kind}_${party ? 'party' : 'account'}` : cfg.kind,
    title: PRINT_TITLES[cfg.kind],
    description: DESCRIPTIONS[`${cfg.kind}:${cfg.shape === 'party' ? (party ? 'party' : 'account') : ''}`],
    date: dateOnly(v.voucher_date),
    currency: v.currency || 'SAR',
    amount,
    amount_in_words: null,
    party: cfg.shape === 'transfer' ? null : { role: party || (cfg.shape === 'expense' && v.party_name) ? cfg.partyType : null, name: v.party_name || null },
    party_vat_number: v.party_vat_number || null,
    supplier_invoice_number: v.supplier_invoice_number || null,
    method: money && (money.kind === 'cash' || money.kind === 'bank') ? money.kind : null,
    money_account: money ? { name: money.name || null, name_ar: money.name_ar || null } : null,
    account: account ? { code: account.account_code || null, name: account.name || null, name_ar: account.name_ar || null } : null,
    reference: v.reference || null,
    note: v.notes || null,
    recorded_by: recordedBy ? { name: recordedBy.full_name || recordedBy.email || null } : null,
    recorded_at: v.posted_at || v.created_at || null,
    journal: { number: doc.journal_number || (journal && journal.journal_number) || null, date: dateOnly(v.voucher_date) },
    reversed,
    reversal: reversed ? {
      at: v.reversed_at,
      date: dateOnly((reversalJournal && reversalJournal.entry_date) || v.reversed_at),
      reason: v.reversal_reason || null,
      journal_number: doc.reversal_journal_number || null,
    } : null,
    allocations: party ? lines : [],
    allocated_total: fromH((party ? lines : []).reduce((sum, line) => sum + toH(line.allocated), 0)),
    /* What a party voucher has not allocated to a document: the party's advance on account. Null for account lines. */
    unallocated: party ? fromH(reversed ? 0 : toH(doc.unallocated)) : null,
    account_lines: accountLines,
  };
}

module.exports = {
  UUID, EXTERNAL_ID, MONEY, DATE, MAX_LINES, KINDS, STATUSES, ERRORS, CONTROL_LABELS, VoucherError,
  kindConfig, messageFor, fail, mapDatabaseError, cleanPayload, cleanAllocations, requestKey, versionOf, listFilters,
  capabilitiesFrom, printVoucher, toH, fromH,
};

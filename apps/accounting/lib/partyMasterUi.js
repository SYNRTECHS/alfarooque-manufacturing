'use strict';

/* Words and field lists for the customer and supplier master pages (components/PartyMasterList.js,
   components/PartyMasterForm.js) and the invoice form's party search. Every text is [English, Arabic]. No server
   code is imported here: this file is bundled for the browser. The rules themselves live in lib/partyMaster.js and
   are enforced by the server. */

const PARTY_UI = {
  customer: {
    api: '/api/customers', base: '/customers', module: 'customers',
    history: '/smartlife/customers', statements: '/smartlife/customers/statement',
    title: ['Customers', 'العملاء'],
    back: ['‹ Customers', '‹ العملاء'],
    add: ['+ New customer', '+ عميل جديد'],
    newTitle: ['New customer', 'عميل جديد'],
    editTitle: ['Edit customer', 'تعديل العميل'],
    viewTitle: ['Customer', 'العميل'],
    statementsLabel: ['Customer statements', 'كشوف حسابات العملاء'],
    intro: [
      'The customer list of Accounting. It is the same list QuotePro and Projects use, so a change here shows there too.',
      'قائمة العملاء في المحاسبة. هي القائمة نفسها المستخدمة في عروض الأسعار والمشاريع، فأي تعديل هنا يظهر هناك أيضاً.',
    ],
    search: ['Search by name, VAT number, phone or email…', 'ابحث بالاسم أو الرقم الضريبي أو الجوال أو البريد…'],
    empty: ['No customers yet.', 'لا يوجد عملاء بعد.'],
    noMatch: ['No customers match this search.', 'لا يوجد عملاء يطابقون هذا البحث.'],
    loadError: ['Could not load the customers. ', 'تعذر تحميل العملاء. '],
    notFound: ['This customer was not found. It may have been deleted in QuotePro or Projects.', 'لم يُعثر على هذا العميل. ربما حُذف من عروض الأسعار أو المشاريع.'],
    created: ['Customer saved.', 'تم حفظ العميل.'],
    updated: ['Customer updated.', 'تم تحديث العميل.'],
    deactivated: ['Customer deactivated.', 'تم إيقاف العميل.'],
    reactivated: ['Customer reactivated.', 'تمت إعادة تفعيل العميل.'],
    confirmDeactivate: [
      'Deactivate this customer? It stays on existing invoices and quotations and can be reactivated; it is no longer offered on new invoices.',
      'إيقاف هذا العميل؟ يبقى في الفواتير وعروض الأسعار الحالية ويمكن إعادة تفعيله، ولن يُعرض في الفواتير الجديدة.',
    ],
    duplicate: ['A customer with this name or VAT number is already in the list:', 'يوجد عميل بهذا الاسم أو الرقم الضريبي في القائمة:'],
    records: ['customers', 'عميل'],
    fields: ['name_en', 'name_ar', 'contact_person', 'phone', 'phone2', 'email', 'vat_number', 'cr_number', 'customer_type', 'code', 'address', 'city', 'country', 'notes'],
    place: 'city',
  },
  supplier: {
    api: '/api/suppliers', base: '/suppliers', module: 'suppliers',
    history: '/smartlife/suppliers', statements: '/smartlife/suppliers/statement',
    title: ['Suppliers', 'الموردون'],
    back: ['‹ Suppliers', '‹ الموردون'],
    add: ['+ New supplier', '+ مورد جديد'],
    newTitle: ['New supplier', 'مورد جديد'],
    editTitle: ['Edit supplier', 'تعديل المورد'],
    viewTitle: ['Supplier', 'المورد'],
    statementsLabel: ['Supplier statements', 'كشوف حسابات الموردين'],
    intro: [
      'The supplier list of Accounting. It is the same list QuotePro uses, so a change here shows there too.',
      'قائمة الموردين في المحاسبة. هي القائمة نفسها المستخدمة في عروض الأسعار، فأي تعديل هنا يظهر هناك أيضاً.',
    ],
    search: ['Search by name, VAT number, phone or email…', 'ابحث بالاسم أو الرقم الضريبي أو الجوال أو البريد…'],
    empty: ['No suppliers yet.', 'لا يوجد موردون بعد.'],
    noMatch: ['No suppliers match this search.', 'لا يوجد موردون يطابقون هذا البحث.'],
    loadError: ['Could not load the suppliers. ', 'تعذر تحميل الموردين. '],
    notFound: ['This supplier was not found. It may have been deleted in QuotePro.', 'لم يُعثر على هذا المورد. ربما حُذف من عروض الأسعار.'],
    created: ['Supplier saved.', 'تم حفظ المورد.'],
    updated: ['Supplier updated.', 'تم تحديث المورد.'],
    deactivated: ['Supplier deactivated.', 'تم إيقاف المورد.'],
    reactivated: ['Supplier reactivated.', 'تمت إعادة تفعيل المورد.'],
    confirmDeactivate: [
      'Deactivate this supplier? It stays on existing purchase invoices and can be reactivated; it is no longer offered on new purchase invoices.',
      'إيقاف هذا المورد؟ يبقى في فواتير المشتريات الحالية ويمكن إعادة تفعيله، ولن يُعرض في فواتير المشتريات الجديدة.',
    ],
    duplicate: ['A supplier with this name or VAT number is already in the list:', 'يوجد مورد بهذا الاسم أو الرقم الضريبي في القائمة:'],
    records: ['suppliers', 'مورد'],
    fields: ['name_en', 'name_ar', 'contact_person', 'phone', 'email', 'vat_number', 'cr_number', 'payment_terms', 'address', 'country', 'notes'],
    place: 'country',
  },
};

/* field -> [English label, Arabic label, input options] */
const FIELD_UI = {
  name_en: ['Name (English)', 'الاسم (بالإنجليزية)', { maxLength: 200, dir: 'ltr' }],
  name_ar: ['Name (Arabic)', 'الاسم (بالعربية)', { maxLength: 200, dir: 'rtl' }],
  contact_person: ['Contact person', 'الشخص المسؤول', { maxLength: 120 }],
  phone: ['Phone', 'الجوال', { maxLength: 30, dir: 'ltr', inputMode: 'tel' }],
  phone2: ['Second phone', 'جوال آخر', { maxLength: 30, dir: 'ltr', inputMode: 'tel' }],
  email: ['Email', 'البريد الإلكتروني', { maxLength: 254, dir: 'ltr', type: 'email' }],
  vat_number: ['VAT number', 'الرقم الضريبي', { maxLength: 20, dir: 'ltr', inputMode: 'numeric' }],
  cr_number: ['Commercial registration', 'السجل التجاري', { maxLength: 30, dir: 'ltr' }],
  customer_type: ['Customer type', 'نوع العميل', { select: true }],
  code: ['Code', 'الرمز', { maxLength: 40, dir: 'ltr' }],
  payment_terms: ['Payment terms', 'شروط الدفع', { maxLength: 120 }],
  address: ['Address', 'العنوان', { maxLength: 500, wide: true }],
  city: ['City', 'المدينة', { maxLength: 80 }],
  country: ['Country', 'الدولة', { maxLength: 80 }],
  notes: ['Notes', 'ملاحظات', { maxLength: 2000, wide: true, textarea: true }],
};

/* The customer types QuotePro offers (same values as lib/partyMaster.js CUSTOMER_TYPES). */
const CUSTOMER_TYPE_UI = {
  hotel: ['Hotel', 'فندق'], contractor: ['Contractor', 'مقاول'], individual: ['Individual', 'فرد'],
  engineer: ['Engineer', 'مهندس'], government: ['Government', 'جهة حكومية'], other: ['Other', 'أخرى'],
};

/* Server field codes (lib/partyMaster.js FIELD_MESSAGES) in both languages. */
const FIELD_ERROR_UI = {
  NAME_REQUIRED: ['Enter the name in English or in Arabic.', 'أدخل الاسم بالإنجليزية أو بالعربية.'],
  NO_HTML: ['The characters < and > are not allowed.', 'لا يُسمح بالرمزين < و >.'],
  TOO_LONG: ['This value is too long.', 'هذه القيمة طويلة جداً.'],
  INVALID: ['This value is not valid.', 'هذه القيمة غير صالحة.'],
  VAT_INVALID: ['A Saudi VAT number has 15 digits and starts and ends with 3.', 'الرقم الضريبي السعودي 15 رقماً يبدأ وينتهي بالرقم 3.'],
  TAX_NUMBER_INVALID: ['A tax number has 5 to 20 letters or digits.', 'الرقم الضريبي من 5 إلى 20 حرفاً أو رقماً.'],
  EMAIL_INVALID: ['The email address is not valid.', 'البريد الإلكتروني غير صالح.'],
  PHONE_INVALID: ['Use digits, spaces and + - ( ) only.', 'استخدم الأرقام والمسافات والرموز + - ( ) فقط.'],
  TYPE_INVALID: ['Choose a customer type from the list.', 'اختر نوع العميل من القائمة.'],
};

/* Request failures by code, for the cases where the server's English sentence is not enough. */
const REQUEST_ERROR_UI = {
  STALE: ['Someone else changed this record after you opened it. Reload it and make your change again.', 'عدّل شخص آخر هذا السجل بعد فتحه. أعد تحميله ثم كرر التعديل.'],
  NOT_FOUND: ['This record was not found.', 'لم يُعثر على هذا السجل.'],
  VALIDATION: ['Check the highlighted fields.', 'راجع الحقول المحددة.'],
  DATABASE: ['The request could not be completed. Please try again.', 'تعذر إتمام الطلب. حاول مرة أخرى.'],
  INTERNAL: ['The request could not be completed. Please try again.', 'تعذر إتمام الطلب. حاول مرة أخرى.'],
};

module.exports = { PARTY_UI, FIELD_UI, CUSTOMER_TYPE_UI, FIELD_ERROR_UI, REQUEST_ERROR_UI };

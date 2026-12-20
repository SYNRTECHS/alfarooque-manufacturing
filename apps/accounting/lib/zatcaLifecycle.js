'use strict';

/* Pure rules of the ZATCA document and certificate lifecycle. No storage, no network; lib/zatcaStore.js uses them and
   the pages show their result.

     certificateHealth      how long a CSID certificate is still valid and how loudly to say so
     syntheticMarkers       what marks a document as test data, so that production refuses it
     classifyFinding        which part of a document one ZATCA finding is about
     correctionGuidance     the next step for a submission in any state, in English and Arabic

   On rejection, two different things can be wrong, and the remedy differs:
     - the stamp, the chain values or the seller details (which come from Settings and the device certificate). The
       accounting document itself is right. After the cause is corrected the SAME document (same number, same amounts)
       is built and signed again. It takes a new counter and chains after the latest document; the rejected one keeps
       its counter and hash and stays on record. This is "re-issue".
     - something the posted document itself says: the buyer, the lines, the amounts, the VAT, the dates, the reason of
       a note. A posted document is never edited, so re-issuing would repeat the same content. The books are corrected
       instead: a credit note for the invoice, then a new invoice.
   The classification follows the rule texts of ZATCA's SDK 238-R3.4.9 (KSA rules file); a finding that cannot be
   placed is left for a person to judge, and nothing is decided automatically. */

const DAY_MS = 24 * 3600 * 1000;
/* Days before expiry at which the certificate state changes. */
const CERTIFICATE_THRESHOLDS = Object.freeze({ notice: 60, warning: 30, critical: 7 });

/* facts: the result of zatcaStore.certificateFacts() ({ valid_to, expired } | { unreadable } | null). */
function certificateHealth(facts, now) {
  const base = { thresholds: CERTIFICATE_THRESHOLDS, valid_to: null, days_left: null };
  if (!facts) return { ...base, state: 'none', en: 'No certificate.', ar: 'لا توجد شهادة.' };
  if (facts.unreadable || !facts.valid_to) return { ...base, state: 'unreadable', en: 'The stored certificate cannot be read.', ar: 'تعذرت قراءة الشهادة المحفوظة.' };
  const left = new Date(facts.valid_to).getTime() - new Date(now).getTime();
  const days = Math.floor(left / DAY_MS);
  const out = { ...base, valid_to: new Date(facts.valid_to).toISOString(), days_left: days };
  if (left < 0) {
    const ago = Math.floor(-left / DAY_MS);
    return { ...out, state: 'expired', en: `The certificate expired ${ago > 0 ? `${ago} day(s) ago` : 'less than a day ago'}. Documents cannot be signed until it is replaced.`, ar: 'انتهت صلاحية الشهادة. لا يمكن توقيع المستندات حتى تُستبدل.' };
  }
  const text = (en, ar) => ({ en: `${en} ${days} day(s) left.`, ar: `${ar} باقي ${days} يوماً.` });
  if (days <= CERTIFICATE_THRESHOLDS.critical) return { ...out, state: 'critical', ...text('The certificate is about to expire: renew it now.', 'الشهادة على وشك الانتهاء: جدِّدها الآن.') };
  if (days <= CERTIFICATE_THRESHOLDS.warning) return { ...out, state: 'warning', ...text('The certificate expires soon: renew it.', 'تنتهي الشهادة قريباً: جدِّدها.') };
  if (days <= CERTIFICATE_THRESHOLDS.notice) return { ...out, state: 'notice', ...text('Plan the renewal of the certificate.', 'خطِّط لتجديد الشهادة.') };
  return { ...out, state: 'ok', ...text('The certificate is valid.', 'الشهادة سارية.') };
}
const needsAttention = health => ['notice', 'warning', 'critical', 'expired', 'unreadable'].includes(health?.state);

/* ---------- synthetic / test documents ---------- */

/* The same markers as acc_zatca_synthetic_marker() in migration v22. Buyer names and line texts are deliberately not
   looked at: a real customer or product may carry such a word. */
const PLACEHOLDER_VAT = /^(399999999\d{6}|300000000000003|311111111111113)$/;
const SYNTHETIC_SELLER = /SYNTHETIC|TEST ONLY|TEST COMPANY \(isolated\)/;
const TEST_NUMBER = /^CMP-|-SYN-/;
const MARKERS = {
  TEST_DOCUMENT_NUMBER: { en: 'The document number is a test number.', ar: 'رقم المستند رقم اختبار.' },
  PLACEHOLDER_SELLER_VAT: { en: 'The seller VAT number is a placeholder used only in tests and samples.', ar: 'الرقم الضريبي للبائع رقم تجريبي يُستخدم في الاختبارات والعينات فقط.' },
  PLACEHOLDER_BUYER_VAT: { en: 'The buyer VAT number is a placeholder used only in tests and samples.', ar: 'الرقم الضريبي للمشتري رقم تجريبي يُستخدم في الاختبارات والعينات فقط.' },
  SYNTHETIC_SELLER_NAME: { en: 'The seller name marks this as test data.', ar: 'اسم البائع يدل على أن هذه بيانات اختبار.' },
};
function syntheticMarkers({ number, sellerName, sellerVat, buyerVat }) {
  const found = [];
  const add = code => found.push({ code, ...MARKERS[code] });
  if (TEST_NUMBER.test(String(number || ''))) add('TEST_DOCUMENT_NUMBER');
  if (PLACEHOLDER_VAT.test(String(sellerVat || '').trim())) add('PLACEHOLDER_SELLER_VAT');
  if (PLACEHOLDER_VAT.test(String(buyerVat || '').trim())) add('PLACEHOLDER_BUYER_VAT');
  if (SYNTHETIC_SELLER.test(String(sellerName || ''))) add('SYNTHETIC_SELLER_NAME');
  return found;
}
/* The same check on a stored signed document (what would actually be sent). */
function syntheticMarkersOfXml(number, xml) {
  const text = String(xml || '');
  const block = tag => (text.match(new RegExp(`<cac:${tag}>([\\s\\S]*?)</cac:${tag}>`)) || [])[1] || '';
  const vat = part => (part.match(/<cbc:CompanyID[^>]*>([^<]*)<\/cbc:CompanyID>/) || [])[1] || '';
  const seller = block('AccountingSupplierParty'); const buyer = block('AccountingCustomerParty');
  return syntheticMarkers({ number, sellerName: (seller.match(/<cbc:RegistrationName>([^<]*)/) || [])[1] || '', sellerVat: vat(seller), buyerVat: vat(buyer) });
}

/* ---------- what a finding is about ---------- */

/* Rules about the stamp, the chain values and the fixed technical fields the software writes. */
const TECHNICAL_RULES = new Set(['BR-KSA-03', 'BR-KSA-05', 'BR-KSA-06', 'BR-KSA-26', 'BR-KSA-27', 'BR-CL-KSA-14', 'BR-KSA-28', 'BR-KSA-29', 'BR-KSA-30', 'BR-KSA-33', 'BR-KSA-34',
  'BR-KSA-60', 'BR-KSA-61', 'BR-KSA-68', 'BR-KSA-70', 'BR-KSA-CL-01', 'BR-KSA-CL-02', 'BR-KSA-CL-03', 'BR-KSA-EN16931-01', 'BR-KSA-EN16931-02', 'BR-KSA-F-01', 'BR-KSA-F-02', 'KSA-13']);
const TECHNICAL_CODE = /^(XSD|QRCODE|QR_|PIH|SIGNATURE|GENERAL|invalid-|signed-|signing|certificate|invoiceHash|hashedXml|invoiceSignedDataDigestValue|signatureValue|xades|X509|publicKey|digital signature)/i;
const TECHNICAL_TEXT = /cryptographic stamp|signature|invoice hash|previous invoice hash|invoice counter|QR code|\bUUID\b|certificate|XSD|schema/i;
/* Rules about the seller, whose details come from Settings (never from the document a clerk typed). */
const SELLER_RULES = new Set(['BR-KSA-08', 'BR-KSA-09', 'BR-KSA-37', 'BR-KSA-39', 'BR-KSA-40', 'BR-KSA-66', 'BR-KSA-F-06-C4', 'BR-KSA-F-06-C6', 'BR-KSA-F-06-C7', 'BR-KSA-F-06-C9']);
const CONTENT_FAMILY = /^(BR-CO-|BR-S-|BR-Z-|BR-E-|BR-O-|BR-AE-|BR-G-|BR-IC-|BR-DEC-|BR-KSA-DEC-|BR-KSA-EN16931-|BR-KSA-F-|BR-CUSTOM-)/;

const FIX = {
  technical: { en: 'A technical value of the stamp or chain. Correct the cause (certificate, software) and re-issue the same document.', ar: 'قيمة تقنية في الختم أو السلسلة. صحِّح السبب (الشهادة أو البرنامج) ثم أعد إصدار المستند نفسه.' },
  seller: { en: 'Seller details come from Settings. Correct them there and re-issue the same document.', ar: 'بيانات البائع تأتي من الإعدادات. صحِّحها هناك ثم أعد إصدار المستند نفسه.' },
  content: { en: 'Part of the posted document. A posted document is not edited: correct the books with a credit note and a new invoice.', ar: 'جزء من المستند المرحَّل. المستند المرحَّل لا يُعدَّل: صحِّح الدفاتر بإشعار دائن وفاتورة جديدة.' },
  unknown: { en: 'Not recognised by this app. Read the message and decide which of the two remedies applies.', ar: 'غير معروف لهذا التطبيق. اقرأ الرسالة وحدِّد أي المعالجتين تنطبق.' },
};

/* finding: { code, message }. Returns 'technical' | 'seller' | 'content' | 'unknown'. */
function classifyFinding(finding) {
  const code = String(finding?.code || '').trim();
  const message = String(finding?.message || '');
  if (TECHNICAL_RULES.has(code) || TECHNICAL_CODE.test(code)) return 'technical';
  if (SELLER_RULES.has(code)) return 'seller';
  if (/\bbuyer\b|\bcustomer\b/i.test(message)) return 'content';
  if (/\bseller\b|\bsupplier\b/i.test(message)) return 'seller';
  if (CONTENT_FAMILY.test(code)) return 'content';
  if (TECHNICAL_TEXT.test(message)) return 'technical';
  if (/^BR-KSA-\d+$/.test(code) || /^BR-\d+$/.test(code)) return message ? 'content' : 'unknown';
  return 'unknown';
}

/* ---------- the next step ---------- */

const DOCUMENT_WORD = { invoice: ['invoice', 'الفاتورة'], credit_note: ['credit note', 'الإشعار الدائن'], debit_note: ['debit note', 'الإشعار المدين'] };
const step = (en, ar) => ({ en, ar });

/* submission: a public submission row (status, mode, document_type, failure_kind, http_status, attempt_count,
   next_attempt_at, validation: { errors, warnings }). options: { replacedBy: the newer revision or null,
   maxAttempts }. Returns { code, tone, title, steps, actions, findings }. Nothing here changes anything. */
function correctionGuidance(submission, { replacedBy = null, maxAttempts = 8 } = {}) {
  const none = { retry: false, reissue: false, reissue_needs_confirmation: false };
  if (!submission) {
    return { code: 'not_prepared', tone: 'neutral', title: step('Not prepared for ZATCA yet.', 'لم يُجهَّز لهيئة الزكاة بعد.'), steps: [step('Prepare (sign) the document from its page. Preparing sends nothing.', 'جهِّز (وقِّع) المستند من صفحته. التجهيز لا يرسل شيئاً.')], actions: none, findings: [] };
  }
  const [docEn, docAr] = DOCUMENT_WORD[submission.document_type] || DOCUMENT_WORD.invoice;
  const errors = submission.validation?.errors || [];
  const warnings = submission.validation?.warnings || [];
  const findings = [...errors.map(f => ({ type: 'error', ...f })), ...warnings.map(f => ({ type: 'warning', ...f }))]
    .map(f => { const kind = classifyFinding(f); return { ...f, about: kind, fix: FIX[kind] }; });
  const clearance = submission.mode === 'clearance';
  if (submission.environment === 'production' && submission.mode !== 'compliance' &&
      ['submitted', 'failed'].includes(submission.status)) {
    return {
      code: 'review', tone: 'warning', title: step('Check the production submission outcome.', 'تحقق من نتيجة الإرسال إلى بيئة الإنتاج.'),
      steps: [step('Confirm the outcome with ZATCA using the stored UUID and invoice hash. Keep the existing document and audit record.',
        'تحقّق من النتيجة لدى الهيئة باستخدام المعرّف الفريد وبصمة الفاتورة. احتفظ بالمستند الحالي وسجل التدقيق.')],
      actions: none, findings,
    };
  }

  switch (submission.status) {
    case 'queued':
      return { code: 'send', tone: 'neutral', title: step('Signed and waiting to be sent.', 'موقَّع وبانتظار الإرسال.'), findings,
        steps: [step(clearance ? 'A standard document must be cleared before it is given to the buyer.' : 'A simplified document must reach ZATCA within 24 hours of issue.', clearance ? 'يجب اعتماد المستند الضريبي قبل تسليمه للمشتري.' : 'يجب أن يصل المستند المبسط إلى الهيئة خلال 24 ساعة من الإصدار.'),
          step('An administrator sends it under Settings → Integrations → ZATCA, or the scheduler does when it is due.', 'يرسله المسؤول من الإعدادات ← التكاملات ← هيئة الزكاة، أو يرسله المجدوِل عند استحقاقه.')],
        actions: { ...none, retry: true } };
    case 'submitted':
      return { code: 'wait', tone: 'neutral', title: step('Being sent now.', 'قيد الإرسال الآن.'), steps: [step('Wait for the answer. If none arrives the attempt is released after five minutes.', 'انتظر الرد. إن لم يصل تُحرَّر المحاولة بعد خمس دقائق.')], actions: none, findings };
    case 'accepted':
      return { code: 'done', tone: 'success', title: step(clearance ? 'Cleared by ZATCA.' : 'Reported to ZATCA.', clearance ? 'اعتمدته الهيئة.' : 'أُبلغت به الهيئة.'), steps: [], actions: none, findings };
    case 'accepted_with_warnings':
      return { code: 'done_with_warnings', tone: 'warning', title: step(clearance ? 'Cleared by ZATCA, with warnings.' : 'Reported to ZATCA, with warnings.', clearance ? 'اعتمدته الهيئة مع تحذيرات.' : 'أُبلغت به الهيئة مع تحذيرات.'),
        steps: [step('The document is accepted and is not sent again. Correct the cause of each warning before the next document: ZATCA may turn warnings into rejections.', 'المستند مقبول ولا يُرسل مرة أخرى. صحِّح سبب كل تحذير قبل المستند التالي: قد تحوّل الهيئة التحذيرات إلى رفض.')], actions: none, findings };
    case 'failed': {
      if (submission.failure_kind === 'held') {
        const status = Number(submission.http_status) || 0;
        const why = status === 401 || status === 403
          ? step('ZATCA refused the device credentials. Check that the certificate is valid and was not replaced, then press Retry.', 'رفضت الهيئة بيانات اعتماد الجهاز. تحقق من أن الشهادة سارية ولم تُستبدل، ثم اضغط إعادة المحاولة.')
          : status === 409
            ? step('ZATCA reported a conflict, for example a document it already holds. Check the document on the Fatoora portal before pressing Retry.', 'أبلغت الهيئة عن تعارض، مثل مستند موجود لديها مسبقاً. تحقق من المستند في بوابة فاتورة قبل الضغط على إعادة المحاولة.')
            : step('ZATCA answered, but not with a verdict on the document. Read the message, correct the cause, then press Retry.', 'ردّت الهيئة لكن دون حكم على المستند. اقرأ الرسالة وصحِّح السبب ثم اضغط إعادة المحاولة.');
        return { code: 'held', tone: 'danger', title: step('Stopped: needs a person. It is not retried automatically.', 'متوقف: يحتاج إلى شخص. لا تُعاد المحاولة تلقائياً.'),
          steps: [why, step('Retry sends the very same signed document: same counter, same hash, same UUID.', 'إعادة المحاولة ترسل المستند الموقَّع نفسه: نفس العدّاد ونفس البصمة ونفس المعرّف.')], actions: { ...none, retry: true }, findings };
      }
      const automatic = !!submission.next_attempt_at && Number(submission.attempt_count) < maxAttempts;
      return { code: automatic ? 'automatic_retry' : 'manual_retry', tone: 'warning',
        title: automatic ? step('No verdict yet: ZATCA could not be reached. It is retried automatically.', 'لا حكم بعد: تعذر الوصول إلى الهيئة. تُعاد المحاولة تلقائياً.') : step('No verdict yet, and the automatic attempts are used up.', 'لا حكم بعد، وقد استُنفدت المحاولات التلقائية.'),
        steps: [step(`Automatic attempts are limited to ${maxAttempts}, with a growing wait between them. The same signed document is sent each time.`, `المحاولات التلقائية محدودة بـ ${maxAttempts}، مع انتظار متزايد بينها. يُرسل المستند الموقَّع نفسه في كل مرة.`),
          ...(automatic ? [] : [step('Press Retry when ZATCA is reachable again.', 'اضغط إعادة المحاولة عند عودة الاتصال بالهيئة.')])], actions: { ...none, retry: true }, findings };
    }
    case 'rejected': {
      const kept = step(`The rejected ${docEn} keeps its counter and hash and stays on record. It is never sent again as it is.`, `يحتفظ ${docAr} المرفوض بعدّاده وبصمته ويبقى في السجل. لا يُرسل مرة أخرى كما هو.`);
      const standard = clearance ? [step('A standard document that ZATCA rejected is not a valid tax invoice: do not give it to the buyer.', 'المستند الضريبي الذي رفضته الهيئة ليس فاتورة ضريبية صحيحة: لا تسلّمه للمشتري.')] : [];
      if (replacedBy) {
        return { code: 'replaced', tone: 'neutral', title: step(`Rejected, and replaced by revision ${replacedBy.revision} (counter ${replacedBy.icv}).`, `مرفوض، وحلّت محله المراجعة ${replacedBy.revision} (العدّاد ${replacedBy.icv}).`), steps: [kept], actions: none, findings };
      }
      const about = new Set(errors.map(classifyFinding));
      if (about.has('content')) {
        const remedy = submission.document_type === 'invoice'
          ? [step('Issue a credit note for the whole invoice from the invoice page (Reverse).', 'أصدر إشعاراً دائناً لكامل الفاتورة من صفحة الفاتورة (عكس).'), step('Create and post a new invoice with the correct details, then prepare and send it.', 'أنشئ فاتورة جديدة بالبيانات الصحيحة ورحِّلها، ثم جهِّزها وأرسلها.')]
          : [step('A posted note is not edited. Cancel its effect with a note of the opposite type, then issue a correct note.', 'الإشعار المرحَّل لا يُعدَّل. ألغِ أثره بإشعار من النوع المعاكس، ثم أصدر إشعاراً صحيحاً.')];
        return { code: 'credit_note_and_new_invoice', tone: 'danger', title: step(`Rejected for what the ${docEn} itself says. It needs a credit note and a new invoice.`, `مرفوض بسبب محتوى ${docAr} نفسه. يحتاج إلى إشعار دائن وفاتورة جديدة.`),
          steps: [...standard, step('What ZATCA refused is part of the posted document (buyer, lines, amounts, VAT, dates or reason). Signing the same content again would be rejected again.', 'ما رفضته الهيئة جزء من المستند المرحَّل (المشتري أو البنود أو المبالغ أو الضريبة أو التواريخ أو السبب). توقيع المحتوى نفسه مرة أخرى سيُرفض مجدداً.'),
            ...remedy, step('Ask your tax adviser how the rejected document and its credit note are to be reported.', 'اسأل مستشارك الضريبي عن طريقة الإبلاغ عن المستند المرفوض وإشعاره الدائن.'), kept],
          actions: { ...none, reissue: true, reissue_needs_confirmation: true }, findings };
      }
      if (errors.length && [...about].every(k => k === 'technical' || k === 'seller')) {
        return { code: 'correct_and_reissue', tone: 'warning', title: step(`Rejected for the stamp or the seller details, not for what the ${docEn} says. Correct the cause and re-issue it.`, `مرفوض بسبب الختم أو بيانات البائع لا بسبب محتوى ${docAr}. صحِّح السبب ثم أعد إصداره.`),
          steps: [...standard, ...(about.has('seller') ? [step('Correct the seller details under Settings (company name, VAT number, national address).', 'صحِّح بيانات البائع في الإعدادات (اسم الشركة، الرقم الضريبي، العنوان الوطني).')] : []),
            ...(about.has('technical') ? [step('Check the device certificate on this page (valid, not replaced). If the cause is in the software, it must be corrected first.', 'تحقق من شهادة الجهاز في هذه الصفحة (سارية ولم تُستبدل). إن كان السبب في البرنامج فيجب تصحيحه أولاً.')] : []),
            step('Press Re-issue: the same document (same number and amounts) is built and signed again, with a new counter, chained after the latest document.', 'اضغط إعادة الإصدار: يُبنى المستند نفسه (نفس الرقم والمبالغ) ويُوقَّع من جديد بعدّاد جديد، مرتبطاً بآخر مستند.'), kept],
          actions: { ...none, reissue: true }, findings };
      }
      return { code: 'review', tone: 'danger', title: step('Rejected. The reason is not one this app can place: a person must decide.', 'مرفوض. السبب لا يستطيع التطبيق تصنيفه: يجب أن يقرر شخص.'),
        steps: [...standard, step('If the cause is outside the document (seller details in Settings, the certificate, the software): correct it and press Re-issue.', 'إن كان السبب خارج المستند (بيانات البائع في الإعدادات، الشهادة، البرنامج): صحِّحه ثم اضغط إعادة الإصدار.'),
          step(`If the cause is in the ${docEn} itself (buyer, lines, amounts, VAT, dates): issue a credit note and a new invoice.`, `إن كان السبب في ${docAr} نفسه (المشتري، البنود، المبالغ، الضريبة، التواريخ): أصدر إشعاراً دائناً وفاتورة جديدة.`), kept],
        actions: { ...none, reissue: true, reissue_needs_confirmation: true }, findings };
    }
    default:
      return { code: 'unknown', tone: 'neutral', title: step(String(submission.status), String(submission.status)), steps: [], actions: none, findings };
  }
}

module.exports = {
  CERTIFICATE_THRESHOLDS, certificateHealth, needsAttention,
  PLACEHOLDER_VAT, syntheticMarkers, syntheticMarkersOfXml,
  classifyFinding, correctionGuidance,
};

'use strict';

/* Arabic amount in words for vouchers, beside lib/amountInWords.js (English). It spells out a real amount and
   invents nothing: the figure is rounded to two decimals first, exactly as the numeric amount is printed, so the
   words and the figure cannot disagree.

   Riyal is masculine and halala feminine, and the counted noun changes with the number:
     1 ريال سعودي واحد · 2 ريالان سعوديان · 3–10 ريالات سعودية · 11–99 ريالاً سعودياً · 100, 1000… ريال سعودي
   For larger numbers the noun follows the last two digits (105 → ريالات, 125 → ريالاً, 200 → ريال). */

const ONES_M = ['', 'واحد', 'اثنان', 'ثلاثة', 'أربعة', 'خمسة', 'ستة', 'سبعة', 'ثمانية', 'تسعة', 'عشرة'];
const ONES_F = ['', 'واحدة', 'اثنتان', 'ثلاث', 'أربع', 'خمس', 'ست', 'سبع', 'ثمان', 'تسع', 'عشر'];
const TENS = ['', '', 'عشرون', 'ثلاثون', 'أربعون', 'خمسون', 'ستون', 'سبعون', 'ثمانون', 'تسعون'];
const HUNDREDS = ['', 'مائة', 'مائتان', 'ثلاثمائة', 'أربعمائة', 'خمسمائة', 'ستمائة', 'سبعمائة', 'ثمانمائة', 'تسعمائة'];
/* [one, two, 3–10, 11–99, after hundreds] */
const SCALES = [
  { value: 1e9, forms: ['مليار', 'ملياران', 'مليارات', 'ملياراً', 'مليار'] },
  { value: 1e6, forms: ['مليون', 'مليونان', 'ملايين', 'مليوناً', 'مليون'] },
  { value: 1e3, forms: ['ألف', 'ألفان', 'آلاف', 'ألفاً', 'ألف'] },
];
const RIYAL = ['ريال سعودي واحد', 'ريالان سعوديان', 'ريالات سعودية', 'ريالاً سعودياً', 'ريال سعودي'];
const HALALA = ['هللة واحدة', 'هللتان', 'هللات', 'هللة', 'هللة'];

/* 1–99, for a masculine or a feminine counted noun. */
function underHundred(n, feminine) {
  const ones = feminine ? ONES_F : ONES_M;
  if (n <= 10) return ones[n];
  if (n === 11) return feminine ? 'إحدى عشرة' : 'أحد عشر';
  if (n === 12) return feminine ? 'اثنتا عشرة' : 'اثنا عشر';
  if (n < 20) return `${ones[n - 10]} ${feminine ? 'عشرة' : 'عشر'}`;
  const unit = n % 10;
  const tens = TENS[Math.floor(n / 10)];
  if (!unit) return tens;
  const unitWord = unit === 1 ? (feminine ? 'إحدى' : 'واحد') : ones[unit];
  return `${unitWord} و${tens}`;
}

/* 1–999. */
function underThousand(n, feminine) {
  const parts = [];
  if (n >= 100) parts.push(HUNDREDS[Math.floor(n / 100)]);
  if (n % 100) parts.push(underHundred(n % 100, feminine));
  return parts.join(' و');
}

/* Which noun form a count takes: 0 one, 1 two, 2 plural (3–10), 3 accusative singular (11–99), 4 singular. */
function nounForm(n) {
  if (n === 1) return 0;
  if (n === 2) return 1;
  const lastTwo = n % 100;
  if (lastTwo >= 3 && lastTwo <= 10) return 2;
  if (lastTwo >= 11) return 3;
  return 4;
}

/* A whole number of at least 1, in words, with its counted noun. The noun is given as its five forms. */
function counted(n, forms, feminine) {
  const form = nounForm(n);
  if (form === 0 || form === 1) return forms[form];
  return `${wholeToWords(n, feminine)} ${forms[form]}`;
}

function wholeToWords(n, feminine) {
  const parts = [];
  let remaining = n;
  for (const scale of SCALES) {
    if (remaining >= scale.value) {
      parts.push(counted(Math.floor(remaining / scale.value), scale.forms, false));
      remaining %= scale.value;
    }
  }
  if (remaining > 0) parts.push(underThousand(remaining, feminine));
  return parts.join(' و');
}

/* e.g. 1250.5 → "ألف ومائتان وخمسون ريالاً سعودياً وخمسون هللة". Empty for anything that is not a finite number
   or is too large to spell reliably (a trillion or more). */
function amountInWordsAr(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) >= 1e12) return '';
  const cents = Math.round(Math.abs(number) * 100);
  const whole = Math.floor(cents / 100);
  const fraction = cents % 100;
  const parts = [];
  if (whole > 0 || fraction === 0) parts.push(whole === 0 ? 'صفر ريال سعودي' : counted(whole, RIYAL, false));
  if (fraction > 0) parts.push(counted(fraction, HALALA, true));
  const text = parts.join(' و');
  return number < 0 && cents > 0 ? `سالب ${text}` : text;
}

module.exports = { amountInWordsAr };

'use strict';

/* The one amount parser of receipt and payment vouchers, used by the page (lib/voucherEditorPayload.js) and the server
   (lib/vouchers.js) alike, so both read a typed amount the same way.

   Accepted: a plain decimal with at most two places (1234, 1234.5, 1234.56) or the same with thousands commas in valid
   groups of three (1,234.56). Up to 13 integer digits. Everything else is refused, never repaired: 12,50 is not 1250,
   1,,2 is not 12, and 1e3, NaN, Infinity, signs, spaces inside and a bare point are refused. */

const PLAIN = /^\d{1,13}(\.\d{1,2})?$/;
const GROUPED = /^\d{1,3}(,\d{3}){1,4}(\.\d{1,2})?$/;

/* The amount as a plain decimal string ('1234.56'), or null when the text is not a valid amount. Zero passes; whether
   zero is allowed is the caller's decision. */
function parseAmount(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const s = String(value).trim();
  if (PLAIN.test(s)) return s;
  if (GROUPED.test(s)) {
    const plain = s.replace(/,/g, '');
    return PLAIN.test(plain) ? plain : null;
  }
  return null;
}

/* Halalas (integer) of a valid amount, or null. */
function amountToHalalas(value) {
  const s = parseAmount(value);
  if (s === null) return null;
  const [whole, fraction = ''] = s.split('.');
  return Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
}

module.exports = { parseAmount, amountToHalalas };

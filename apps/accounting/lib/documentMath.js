'use strict';

/* Exact money maths for native sales invoices and purchase bills.
   No floating point: every input is parsed to a scaled BigInt, every result is whole halalas
   (1/100 SAR). Rounding is half away from zero (= PostgreSQL numeric round()), applied per line;
   document totals are plain sums of the rounded line values, so they can never disagree with the lines.

   Rule per line (identical to acc_compute_line in supabase/acc-schema-v05-native-documents.sql, and a
   test proves the two agree):
     gross = round(qty * unit_price, 2)
     net   = round(qty * unit_price * (1 - discount_pct / 100), 2)
     tax   = round(net * tax_rate / 100, 2)
     total = net + tax
   Limits: qty <= 3 decimals, unit_price <= 4, discount_pct <= 4, tax_rate <= 4 (SmartLife stores 4). */

class DocumentMathError extends Error {
  constructor(message, field, code = 'invalid_number') {
    super(message);
    this.name = 'DocumentMathError';
    this.field = field;
    this.code = code;
  }
}

const SCALE = { qty: 3, price: 4, pct: 4, rate: 4 };
/* Users see these messages (the API returns them as-is), so they name the column on the form, not the field id.
   error.field keeps the id for programmatic use. */
const LABEL = { qty: 'Quantity', unit_price: 'Unit price', discount_pct: 'Discount %', tax_rate: 'VAT %' };

function parseScaled(value, decimals, field) {
  const label = LABEL[field] || field;
  if (value === null || value === undefined || value === '') throw new DocumentMathError(`${label} is required.`, field, 'required');
  const text = typeof value === 'number' ? (Number.isFinite(value) ? String(value) : '') : String(value).trim();
  if (/e/i.test(text)) throw new DocumentMathError(`${label} must be a plain number.`, field);
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) throw new DocumentMathError(`${label} must be zero or a positive number.`, field);
  const fraction = match[2] || '';
  if (fraction.length > decimals) throw Object.assign(new DocumentMathError(`${label} allows at most ${decimals} decimal places.`, field, 'too_many_decimals'), { decimals });
  return BigInt(match[1] + fraction.padEnd(decimals, '0'));
}

/* Integer division rounding half away from zero (operands here are non-negative). */
function roundDiv(numerator, denominator) {
  return (numerator * 2n + denominator) / (denominator * 2n);
}

function formatHalalas(halalas) {
  const negative = halalas < 0n;
  const abs = negative ? -halalas : halalas;
  const whole = abs / 100n;
  const cents = String(abs % 100n).padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${cents}`;
}

function computeLine(input) {
  const qty = parseScaled(input.qty, SCALE.qty, 'qty');
  const price = parseScaled(input.unit_price, SCALE.price, 'unit_price');
  const pct = parseScaled(input.discount_pct ?? 0, SCALE.pct, 'discount_pct');
  const rate = parseScaled(input.tax_rate ?? 0, SCALE.rate, 'tax_rate');
  if (qty === 0n) throw new DocumentMathError('Quantity must be greater than zero.', 'qty', 'zero_quantity');
  if (pct > 1000000n) throw new DocumentMathError('Discount % cannot be more than 100.', 'discount_pct', 'out_of_range');
  if (rate > 1000000n) throw new DocumentMathError('VAT % cannot be more than 100.', 'tax_rate', 'out_of_range');

  const raw = qty * price; // scale 1e7
  const grossH = roundDiv(raw, 100000n);
  const netH = roundDiv(raw * (1000000n - pct), 100000000000n); // scale 1e13 -> halalas
  const taxH = roundDiv(netH * rate, 1000000n);
  return { grossH, discountH: grossH - netH, netH, taxH, totalH: netH + taxH };
}

function computeDocument(lines) {
  if (!Array.isArray(lines) || lines.length === 0) throw new DocumentMathError('At least one line is required.', 'lines', 'no_lines');
  const out = lines.map((line, index) => {
    try { return computeLine(line); }
    catch (error) {
      if (error instanceof DocumentMathError) { error.line = index + 1; error.message = `Line ${index + 1}: ${error.message}`; }
      throw error;
    }
  });
  const sum = key => out.reduce((total, line) => total + line[key], 0n);
  const totals = { grossH: sum('grossH'), discountH: sum('discountH'), netH: sum('netH'), taxH: sum('taxH'), totalH: sum('totalH') };
  return {
    lines: out.map(line => ({ gross: formatHalalas(line.grossH), discount: formatHalalas(line.discountH), net: formatHalalas(line.netH), tax: formatHalalas(line.taxH), total: formatHalalas(line.totalH) })),
    totals: { gross: formatHalalas(totals.grossH), discount: formatHalalas(totals.discountH), subtotal: formatHalalas(totals.netH), tax: formatHalalas(totals.taxH), total: formatHalalas(totals.totalH) },
  };
}

const LABEL_AR = { qty: 'الكمية', unit_price: 'سعر الوحدة', discount_pct: 'الخصم %', tax_rate: 'ضريبة القيمة المضافة %' };

/* The same validation message in the form's language. English is the error's own message. */
function lineErrorText(error, lang) {
  if (!error) return '';
  if (lang !== 'ar' || !(error instanceof DocumentMathError)) return error.message || String(error);
  const label = LABEL_AR[error.field] || error.field;
  const text = {
    required: `${label} مطلوب.`,
    invalid_number: `${label} يجب أن يكون صفراً أو رقماً موجباً.`,
    too_many_decimals: `${label} يسمح بـ ${error.decimals ?? ''} منازل عشرية كحد أقصى.`,
    zero_quantity: 'يجب أن تكون الكمية أكبر من صفر.',
    out_of_range: `${label} لا يمكن أن يتجاوز 100.`,
    no_lines: 'يلزم بند واحد على الأقل.',
  }[error.code] || error.message;
  return error.line ? `البند ${error.line}: ${text}` : text;
}

module.exports = { DocumentMathError, computeLine, computeDocument, formatHalalas, parseScaled, roundDiv, lineErrorText };

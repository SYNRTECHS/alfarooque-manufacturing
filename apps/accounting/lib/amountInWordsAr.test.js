'use strict';

/* Arabic amount in words (lib/amountInWordsAr.js). Every expected text is written out by hand. */

const test = require('node:test');
const assert = require('node:assert/strict');
const { amountInWordsAr } = require('./amountInWordsAr');
const { amountInWords } = require('./amountInWords');

test('riyals: the counted noun follows the number (one, two, 3–10, 11–99, hundreds and thousands)', () => {
  const cases = [
    [0, 'صفر ريال سعودي'], [1, 'ريال سعودي واحد'], [2, 'ريالان سعوديان'], [3, 'ثلاثة ريالات سعودية'], [10, 'عشرة ريالات سعودية'],
    [11, 'أحد عشر ريالاً سعودياً'], [12, 'اثنا عشر ريالاً سعودياً'], [15, 'خمسة عشر ريالاً سعودياً'], [20, 'عشرون ريالاً سعودياً'],
    [21, 'واحد وعشرون ريالاً سعودياً'], [85, 'خمسة وثمانون ريالاً سعودياً'], [100, 'مائة ريال سعودي'], [105, 'مائة وخمسة ريالات سعودية'],
    [250, 'مائتان وخمسون ريالاً سعودياً'], [999, 'تسعمائة وتسعة وتسعون ريالاً سعودياً'],
    [1000, 'ألف ريال سعودي'], [2000, 'ألفان ريال سعودي'], [3000, 'ثلاثة آلاف ريال سعودي'], [11000, 'أحد عشر ألفاً ريال سعودي'],
    [100000, 'مائة ألف ريال سعودي'], [1000000, 'مليون ريال سعودي'], [3000000, 'ثلاثة ملايين ريال سعودي'],
  ];
  for (const [value, text] of cases) assert.equal(amountInWordsAr(value), text, String(value));
});

test('halalas are feminine and are left out when there are none', () => {
  const cases = [
    [0.01, 'هللة واحدة'], [0.02, 'هللتان'], [0.05, 'خمس هللات'], [0.1, 'عشر هللات'], [0.11, 'إحدى عشرة هللة'], [0.12, 'اثنتا عشرة هللة'],
    [0.13, 'ثلاث عشرة هللة'], [0.25, 'خمس وعشرون هللة'], [0.5, 'خمسون هللة'], [0.91, 'إحدى وتسعون هللة'],
    [1250.5, 'ألف ومائتان وخمسون ريالاً سعودياً وخمسون هللة'],
    [2345678.91, 'مليونان وثلاثمائة وخمسة وأربعون ألفاً وستمائة وثمانية وسبعون ريالاً سعودياً وإحدى وتسعون هللة'],
  ];
  for (const [value, text] of cases) assert.equal(amountInWordsAr(value), text, String(value));
});

test('the words follow the same two-decimal rounding as the figure, and as the English words', () => {
  assert.equal(amountInWordsAr('99.999'), 'مائة ريال سعودي');
  assert.equal(amountInWords('99.999'), 'one hundred saudi riyals zero halalas');
  assert.equal(amountInWordsAr('400.00'), 'أربعمائة ريال سعودي');
  assert.equal(amountInWordsAr(0.004), 'صفر ريال سعودي');
  assert.equal(amountInWordsAr(-5), 'سالب خمسة ريالات سعودية');
  assert.equal(amountInWordsAr(-0.001), 'صفر ريال سعودي', 'never "minus zero"');
});

test('anything that is not an amount, or is too large to spell reliably, gives no words', () => {
  for (const value of [NaN, Infinity, 'abc', undefined, 1e12, -1e12]) assert.equal(amountInWordsAr(value), '', String(value));
  assert.equal(amountInWordsAr(null), 'صفر ريال سعودي', 'null is zero, as in the English words');
});

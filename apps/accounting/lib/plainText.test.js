'use strict';
const test = require('node:test'); const assert = require('node:assert/strict');
const { plainText } = require('./plainText');
test('stored HTML notes become readable text; plain text and empty values are untouched', () => {
  assert.equal(plainText('&lt;p&gt;رقم فاتورة المورد 21100207233&lt;&sol;p&gt;'), 'رقم فاتورة المورد 21100207233');
  assert.equal(plainText('<p/>رقم 6045<p>'), 'رقم 6045');
  assert.equal(plainText('A &amp; B &nbsp; C'), 'A & B C');
  assert.equal(plainText('rent 5 < 6'), 'rent 5 < 6');
  assert.equal(plainText('plain'), 'plain');
  assert.equal(plainText(null), null);
  assert.equal(plainText(''), '');
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { encryptSecrets, decryptSecrets } = require('./zatcaSecrets');

test('EGS credentials require their own key and cannot cross environments', () => {
  const data = { private_key: 'fixture', api_secret: 'test' };
  const seal = () => encryptSecrets(data, 'simulation');
  delete process.env.ZATCA_ENCRYPTION_KEY;
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  assert.throws(seal);
  process.env.ZATCA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  const row = { ...seal(), environment: 'simulation' };
  assert.notEqual(row.secret_iv, seal().secret_iv);
  assert.deepEqual(decryptSecrets(row), data);
  assert.throws(() => decryptSecrets({ ...row, environment: 'production' }));
  assert.throws(() => decryptSecrets({ ...row, secret_tag: row.secret_tag.slice(4) }));
  assert.throws(() => decryptSecrets({ ...row, secret_ciphertext: row.secret_ciphertext.slice(0, -4) }));
  process.env.ZATCA_ENCRYPTION_KEY = randomBytes(32).toString('hex');
  assert.throws(() => decryptSecrets(row));
});

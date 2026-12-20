'use strict';

const crypto = require('node:crypto');

// One isolated key for Accounting EGS material. Never fall back to a login secret.
function credentials(environment) {
  const raw = process.env.ZATCA_ENCRYPTION_KEY;
  if (!/^[a-f0-9]{64}$/i.test(raw || '') || !['sandbox', 'simulation', 'production'].includes(environment)) {
    throw new Error('ZATCA encryption configuration unavailable.');
  }
  const key = Buffer.from(raw, 'hex');
  const id = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
  const prefix = 'v1.' + id + '.';
  return { key, prefix, aad: Buffer.from('acc_zatca_devices/' + environment + '/' + prefix) };
}

function encryptSecrets(secrets, environment) {
  const { key, prefix, aad } = credentials(environment);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const body = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  return { secret_ciphertext: prefix + body.toString('base64'), secret_iv: iv.toString('base64'), secret_tag: cipher.getAuthTag().toString('base64') };
}

function decryptSecrets(row) {
  const { key, prefix, aad } = credentials(row.environment);
  if (!row.secret_ciphertext.startsWith(prefix)) throw new Error('ZATCA key identifier mismatch. Verify key provisioning.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(row.secret_iv, 'base64'), { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(row.secret_tag, 'base64'));
  const body = Buffer.from(row.secret_ciphertext.slice(prefix.length), 'base64');
  return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8'));
}

module.exports = { encryptSecrets, decryptSecrets };

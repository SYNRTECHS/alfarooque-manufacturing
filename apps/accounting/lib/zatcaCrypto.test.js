'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const {
  ZatcaCryptoError, CSR_TEMPLATE_NAMES, OID, generateKeyPair, loadPrivateKey, publicKeyDerOf, buildCsr, parseCsr, verifyCsr, csrToBase64,
  parseCertificate, buildSelfSignedTestCertificate, der, derDecode, decodeOid, pemToDer, derToPem,
} = require('./zatcaCrypto');

/* A fixed secp256k1 key built from a constant scalar at test time (SEC1), so no key material is stored in the repo
   and everything derived from the key alone is the same on every run. Test-only. */
const fixtureKeyPem = label => derToPem(der.seq(der.int(1), der.octet(crypto.createHash('sha256').update(label).digest()), der.context(0, der.oid(OID.secp256k1))), 'EC PRIVATE KEY');
const KEY = fixtureKeyPem('zatca-unit-test-fixture-key');
const OTHER_KEY = fixtureKeyPem('zatca-unit-test-other-key');

const fields = (over = {}) => ({
  commonName: 'TST-886431145-399999999900003', serialNumber: '1-TST|2-TST|3-ed22f1d8-e6a2-1118-9b58-d9a8f11e445f', organizationIdentifier: '310457852700003',
  organizationUnitName: 'AAAA For Technology', organizationName: 'Maximum Speed Tech Supply LTD', countryName: 'SA', invoiceType: '1100',
  locationAddress: 'RRRD2929', industryBusinessCategory: 'Supply activities', environment: 'sandbox', ...over,
});

/* The CSR the official SDK (238-R3.4.9, `fatoora -csr -nonprod -pem`) produced for the configuration above with its
   own throwaway key. A CSR holds only a public key. */
const SDK_SANDBOX_CSR = `-----BEGIN CERTIFICATE REQUEST-----
MIICHzCCAcUCAQAwezELMAkGA1UEBhMCU0ExHDAaBgNVBAsME0FBQUEgRm9yIFRl
Y2hub2xvZ3kxJjAkBgNVBAoMHU1heGltdW0gU3BlZWQgVGVjaCBTdXBwbHkgTFRE
MSYwJAYDVQQDDB1UU1QtODg2NDMxMTQ1LTM5OTk5OTk5OTkwMDAwMzBWMBAGByqG
SM49AgEGBSuBBAAKA0IABLvD4D1YMYsT07e/Rzd9oeLCgmvOjj+1sDUVEkKUAUEN
RQaJaQyLjZsVcZZA2iVYpFlhJ6VKM66u/HzvE7zBhf2ggeowgecGCSqGSIb3DQEJ
DjGB2TCB1jAkBgkrBgEEAYI3FAIEFwwVVFNUWkFUQ0EtQ29kZS1TaWduaW5nMIGt
BgNVHREEgaUwgaKkgZ8wgZwxOzA5BgNVBAQMMjEtVFNUfDItVFNUfDMtZWQyMmYx
ZDgtZTZhMi0xMTE4LTliNTgtZDlhOGYxMWU0NDVmMR8wHQYKCZImiZPyLGQBAQwP
MzEwNDU3ODUyNzAwMDAzMQ0wCwYDVQQMDAQxMTAwMREwDwYDVQQaDAhSUlJEMjky
OTEaMBgGA1UEDwwRU3VwcGx5IGFjdGl2aXRpZXMwCgYIKoZIzj0EAwIDSAAwRQIg
SUtPVnhdXPTFs8AFVx4n6URVxGr5e1AEr0GL4c6DWLkCIQC8+WlRNyINxH6gFkEK
mPXfJRjxFMLqpqkBc4LPRcOOQQ==
-----END CERTIFICATE REQUEST-----
`;

test('generateKeyPair returns a usable secp256k1 pair', () => {
  const pair = generateKeyPair();
  assert.match(pair.privateKeyPem, /^-----BEGIN PRIVATE KEY-----/);
  assert.match(pair.publicKeyPem, /^-----BEGIN PUBLIC KEY-----/);
  assert.equal(loadPrivateKey(pair.privateKeyPem).asymmetricKeyDetails.namedCurve, 'secp256k1');
  assert.ok(pair.publicKeyDer.equals(publicKeyDerOf(pair.privateKeyPem)));
  assert.equal(pair.publicKeyDer.length, 88); // the SubjectPublicKeyInfo size ZATCA's QR tag 8 carries
  const message = Buffer.from('zatca');
  assert.ok(crypto.verify('sha256', message, crypto.createPublicKey(pair.publicKeyPem), crypto.sign('sha256', message, loadPrivateKey(pair.privateKeyPem))));
  assert.notEqual(generateKeyPair().privateKeyPem, pair.privateKeyPem);
});

test('loadPrivateKey accepts PKCS#8, SEC1 and a bare base64 body, and only secp256k1', () => {
  const expected = publicKeyDerOf(KEY);
  const key = loadPrivateKey(KEY);
  const pkcs8 = key.export({ format: 'pem', type: 'pkcs8' });
  const sec1 = key.export({ format: 'pem', type: 'sec1' });
  for (const form of [pkcs8, sec1, pkcs8.replace(/-----[^-]+-----|\s/g, ''), sec1.replace(/-----[^-]+-----|\s/g, ''), key]) {
    assert.ok(publicKeyDerOf(form).equals(expected));
  }
  const p256 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' });
  assert.throws(() => loadPrivateKey(p256), e => e instanceof ZatcaCryptoError && e.code === 'UNSUPPORTED_KEY');
  assert.throws(() => loadPrivateKey('not a key'), e => e.code === 'INVALID_PRIVATE_KEY');
  assert.throws(() => loadPrivateKey(''), e => e.code === 'INVALID_PRIVATE_KEY');
  // An error never repeats the key text.
  try { loadPrivateKey(`${pkcs8.slice(0, 60)}broken`); assert.fail('should throw'); } catch (e) { assert.ok(!e.message.includes(pkcs8.slice(30, 50))); }
});

test('DER helpers round-trip, including long lengths and multi-byte OID arcs', () => {
  const big = Buffer.alloc(300, 0x41);
  const encoded = der.seq(der.int(0), der.oid('1.3.6.1.4.1.311.20.2'), der.utf8('شركة'), der.octet(big), der.set(der.printable('SA')), der.int(128), der.int(2n ** 70n));
  const node = derDecode(encoded);
  assert.equal(node.tag, 0x30);
  assert.equal(node.children.length, 7);
  assert.equal(decodeOid(node.children[1]), '1.3.6.1.4.1.311.20.2');
  assert.equal(node.children[2].value.toString('utf8'), 'شركة');
  assert.ok(node.children[3].value.equals(big));
  assert.equal(node.children[5].value.toString('hex'), '0080'); // positive INTEGER keeps its sign byte
  assert.equal(BigInt(`0x${node.children[6].value.toString('hex')}`), 2n ** 70n);
  assert.equal(decodeOid(derDecode(der.oid(OID.userId))), '0.9.2342.19200300.100.1.1');
  assert.equal(der.oid('2.5.4.3').toString('hex'), '0603550403');
  assert.throws(() => derDecode(Buffer.concat([encoded, Buffer.from([0])])), e => e.code === 'DER_DECODE');
  assert.throws(() => derDecode(encoded.subarray(0, encoded.length - 1)), e => e.code === 'DER_DECODE');
  assert.ok(pemToDer(derToPem(encoded, 'X')).equals(encoded));
});

test('buildCsr produces the ZATCA CSR: subject, template extension, subjectAltName directory name, ECDSA-SHA256', () => {
  const pem = buildCsr(fields(), KEY);
  assert.match(pem, /^-----BEGIN CERTIFICATE REQUEST-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE REQUEST-----\n$/);
  const csr = parseCsr(pem);
  assert.equal(csr.version, 0);
  assert.deepEqual(csr.subject.map(a => [a.name, a.value, a.tag]), [
    ['countryName', 'SA', 0x13], ['organizationalUnitName', 'AAAA For Technology', 0x0c],
    ['organizationName', 'Maximum Speed Tech Supply LTD', 0x0c], ['commonName', 'TST-886431145-399999999900003', 0x0c],
  ]);
  assert.equal(csr.publicKeyAlgorithm, OID.ecPublicKey);
  assert.equal(csr.curve, OID.secp256k1);
  assert.ok(csr.publicKeyDer.equals(publicKeyDerOf(KEY)));
  assert.deepEqual(csr.extensions, [OID.certificateTemplateName, OID.subjectAltName]);
  assert.equal(csr.templateName, 'TSTZATCA-Code-Signing');
  assert.deepEqual(csr.subjectAltName.map(a => [a.oid, a.value, a.tag]), [
    ['2.5.4.4', '1-TST|2-TST|3-ed22f1d8-e6a2-1118-9b58-d9a8f11e445f', 0x0c], ['0.9.2342.19200300.100.1.1', '310457852700003', 0x0c],
    ['2.5.4.12', '1100', 0x0c], ['2.5.4.26', 'RRRD2929', 0x0c], ['2.5.4.15', 'Supply activities', 0x0c],
  ]);
  assert.equal(csr.signatureAlgorithm, OID.ecdsaWithSha256);
  assert.equal(verifyCsr(pem), true);
  assert.equal(Buffer.from(csrToBase64(pem), 'base64').toString('utf8'), pem.trim());
});

test('the request body is byte-identical to the official SDK CSR apart from the public key', () => {
  const sdk = parseCsr(SDK_SANDBOX_CSR);
  assert.equal(verifyCsr(SDK_SANDBOX_CSR), true); // our reader and verifier accept the SDK's own CSR
  assert.equal(sdk.templateName, 'TSTZATCA-Code-Signing');
  const ours = parseCsr(buildCsr(fields(), KEY));
  assert.equal(ours.certificationRequestInfo.length, sdk.certificationRequestInfo.length);
  const at = sdk.certificationRequestInfo.indexOf(sdk.publicKeyDer);
  assert.ok(at > 0);
  const expected = Buffer.from(sdk.certificationRequestInfo);
  ours.publicKeyDer.copy(expected, at);
  assert.ok(ours.certificationRequestInfo.equals(expected));
  // Same key, same fields: the signed body is deterministic (only the ECDSA signature differs between runs).
  assert.ok(parseCsr(buildCsr(fields(), KEY)).certificationRequestInfo.equals(ours.certificationRequestInfo));
});

test('each environment names its own certificate template', () => {
  assert.deepEqual(CSR_TEMPLATE_NAMES, { sandbox: 'TSTZATCA-Code-Signing', simulation: 'PREZATCA-Code-Signing', production: 'ZATCA-Code-Signing' });
  for (const [environment, template] of Object.entries(CSR_TEMPLATE_NAMES)) {
    const pem = buildCsr(fields({ environment }), KEY);
    assert.equal(parseCsr(pem).templateName, template);
    assert.equal(verifyCsr(pem), true);
  }
});

test('Arabic names are carried as UTF-8', () => {
  const csr = parseCsr(buildCsr(fields({ organizationName: 'مصنع الفاروق', organizationUnitName: 'فرع جدة', industryBusinessCategory: 'صناعة' }), KEY));
  assert.equal(csr.subject.find(a => a.name === 'organizationName').value, 'مصنع الفاروق');
  assert.equal(csr.subject.find(a => a.name === 'organizationalUnitName').value, 'فرع جدة');
  assert.equal(csr.subjectAltName[4].value, 'صناعة');
});

test('a CSR whose signature was not made by the key it carries fails verification', () => {
  const mine = pemToDer(buildCsr(fields(), KEY));
  const theirs = parseCsr(buildCsr(fields(), OTHER_KEY));
  const root = derDecode(mine);
  // Our request body and public key, the other key's signature.
  const forged = derToPem(der.seq(root.children[0].raw, root.children[1].raw, der.bitString(theirs.signature)), 'CERTIFICATE REQUEST');
  assert.equal(parseCsr(forged).subject[3].value, 'TST-886431145-399999999900003');
  assert.equal(verifyCsr(forged), false);
  // A single changed byte in the signed body (the invoice-type digit) also fails.
  const tampered = Buffer.from(mine);
  const at = tampered.indexOf(Buffer.from('1100'));
  tampered[at] = 0x30;
  assert.equal(parseCsr(derToPem(tampered, 'CERTIFICATE REQUEST')).subjectAltName[2].value, '0100');
  assert.equal(verifyCsr(derToPem(tampered, 'CERTIFICATE REQUEST')), false);
});

test('CSR fields are validated the way the SDK validates its configuration file', () => {
  const rejects = (over, field) => assert.throws(() => buildCsr(fields(over), KEY), e => e instanceof ZatcaCryptoError && e.code === 'INVALID_CSR_FIELD' && e.field === field, `${field} ${JSON.stringify(over)}`);
  rejects({ commonName: '' }, 'commonName');
  rejects({ serialNumber: 'TST-1' }, 'serialNumber');
  rejects({ serialNumber: '1-a=b|2-c|3-d' }, 'serialNumber');
  rejects({ organizationIdentifier: '31045785270000' }, 'organizationIdentifier');
  rejects({ organizationIdentifier: '210457852700003' }, 'organizationIdentifier');
  rejects({ organizationIdentifier: '310457852700004' }, 'organizationIdentifier');
  rejects({ organizationIdentifier: '310457852710003', organizationUnitName: 'Riyadh Branch' }, 'organizationUnitName'); // VAT group needs a 10-digit TIN
  rejects({ countryName: 'SAU' }, 'countryName');
  rejects({ invoiceType: '1200' }, 'invoiceType');
  rejects({ invoiceType: '11' }, 'invoiceType');
  rejects({ organizationName: 'A & B' }, 'organizationName');
  rejects({ locationAddress: 'Street_1' }, 'locationAddress');
  rejects({ environment: 'prod' }, 'environment');
  assert.equal(verifyCsr(buildCsr(fields({ organizationIdentifier: '310457852710003', organizationUnitName: '3104578527' }), KEY)), true);
  assert.throws(() => buildCsr(fields(), 'not a key'), e => e.code === 'INVALID_PRIVATE_KEY');
});

test('parseCertificate reads what signing needs, with the issuer written the way Java prints it', () => {
  const pem = buildSelfSignedTestCertificate({ privateKeyPem: KEY, commonName: 'TST-886431145-399999999900003', organizationName: 'Unit Test, Factory', serialNumber: 566492003643246896119699780459617885781189807944n });
  const certificate = parseCertificate(pem);
  assert.equal(certificate.serialNumber, '566492003643246896119699780459617885781189807944');
  assert.equal(certificate.issuerName, 'CN=TST-886431145-399999999900003, O="Unit Test, Factory", C=SA'); // most specific first; a comma forces quotes
  assert.equal(certificate.subjectName, certificate.issuerName);
  assert.ok(certificate.publicKeyDer.equals(publicKeyDerOf(KEY)));
  assert.equal(certificate.base64, pem.replace(/-----[^-]+-----|\s/g, ''));
  assert.ok(crypto.verify('sha256', certificate.tbsCertificate, certificate.publicKey, certificate.signature));
  // Node's own X.509 reader agrees on the serial number and key.
  const x509 = new crypto.X509Certificate(pem);
  assert.equal(BigInt(`0x${x509.serialNumber}`).toString(10), certificate.serialNumber);
  assert.ok(x509.publicKey.export({ format: 'der', type: 'spki' }).equals(certificate.publicKeyDer));
  // The bare base64 body (how ZATCA returns a CSID) is accepted too.
  assert.equal(parseCertificate(certificate.base64).serialNumber, certificate.serialNumber);
  assert.throws(() => parseCertificate('AAAA'), e => e.code === 'INVALID_CERTIFICATE');
  assert.throws(() => parseCertificate(SDK_SANDBOX_CSR), e => e.code === 'INVALID_CERTIFICATE');
});

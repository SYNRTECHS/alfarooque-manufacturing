'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { buildZatcaInvoice, invoiceHash: generatorHash, INITIAL_PIH } = require('./zatcaPhase2');
const { OID, der, derToPem, publicKeyDerOf, parseCertificate, buildSelfSignedTestCertificate } = require('./zatcaCrypto');
const { ZatcaSigningError, canonicalInvoice, invoiceHash, phase2Qr, decodePhase2Qr, certificateDigest, signInvoice, verifySignedInvoice } = require('./zatcaSigner');

/* Fixed test key built from a constant scalar at test time; its certificate is self-signed here. Neither is a ZATCA
   credential. */
const fixtureKeyPem = label => derToPem(der.seq(der.int(1), der.octet(crypto.createHash('sha256').update(label).digest()), der.context(0, der.oid(OID.secp256k1))), 'EC PRIVATE KEY');
const KEY = fixtureKeyPem('zatca-unit-test-fixture-key');
const OTHER_KEY = fixtureKeyPem('zatca-unit-test-other-key');
const CERT = buildSelfSignedTestCertificate({ privateKeyPem: KEY, commonName: 'TST-886431145-399999999900003', serialNumber: 987654321012345678901234567890n });
const OTHER_CERT = buildSelfSignedTestCertificate({ privateKeyPem: OTHER_KEY, commonName: 'TST-OTHER' });
const SIGNING_TIME = '2026-12-10T12:00:00';

const seller = { name: 'SYNTHETIC TEST SELLER CO', vatNumber: '399999999900003', crNumber: '1010010000',
  address: { street: 'SYNTHETIC TEST STREET', buildingNumber: '1234', district: 'SYNTHETIC DISTRICT', city: 'Riyadh', postalCode: '12345' } };
const buyerAddress = { street: 'SYNTHETIC BUYER ROAD', buildingNumber: '4321', district: 'SYNTHETIC BUYER DISTRICT', city: 'Jeddah', postalCode: '21451', countryCode: 'SA' };
const line = { description: 'Cabinet "A&B" <oak>', qty: '3', unit_price: '199.99', tax_rate: '15', line_gross: '599.97', line_discount: '15.00', line_net: '584.97', line_tax: '87.75' };
const doc = (over = {}) => ({ kind: 'invoice', number: 'INV-SYN-00001', uuid: '14d63001-4761-4534-908f-9707e03fbbf4', invoiceDate: '2026-12-10',
  postedAt: '2026-12-10T09:15:00Z', customerName: 'SYNTHETIC WALK-IN CUSTOMER', customerVat: null, customerAddress: null,
  lines: [line], subtotal: '584.97', tax_amount: '87.75', total_amount: '672.72', ...over });
const standard = { customerName: 'SYNTHETIC BUYER TRADING CO', customerVat: '311111111111113', customerAddress: buyerAddress };
const note = { original: { number: 'INV-SYN-00001', date: '2026-12-10' }, reason: 'SYNTHETIC: goods returned' };
const build = (over, chain = { icv: 1, pih: INITIAL_PIH }) => buildZatcaInvoice(doc(over), seller, chain).xml;
const sign = (xml, over = {}) => signInvoice({ xml, privateKeyPem: KEY, certificatePem: CERT, signingTime: SIGNING_TIME, ...over });
const codes = result => result.errors.map(e => e.code);

/* A deliberately non-canonical document (CRLF, comments, CDATA, single quotes, unordered attributes and namespace
   declarations, empty-element tags, character references, and a UBLExtensions, QR reference and cac:Signature that
   must be left out). The expected value is what the official SDK 238-R3.4.9 printed for this exact file with
   `fatoora -generateHash`. */
const TRICKY = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!-- leading comment -->',
  "<Invoice xmlns:ext='urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2' xmlns:cbc=\"urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2\"",
  '    xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2">',
  '  <ext:UBLExtensions><ext:UBLExtension><ext:ExtensionContent><x xmlns="urn:x">gone</x></ext:ExtensionContent></ext:UBLExtension></ext:UBLExtensions>',
  '  <cbc:ID>T-1</cbc:ID><!-- inner comment --><cbc:Note   languageID = "en"  >a &amp; b &lt; c &gt; d "q" &apos;s&apos; &#169; &#x645; cr&#13;end</cbc:Note>',
  '  <cbc:Note><![CDATA[raw <tag> & "text" ]]> tail</cbc:Note>',
  '  <cbc:InvoiceTypeCode name="0200000" listID=\'a&#x9;b&#10;c "&quot;" &lt;\'>388</cbc:InvoiceTypeCode>',
  '  <cbc:Empty/><cbc:Empty2 />',
  '  <cac:AdditionalDocumentReference><cbc:ID>ICV</cbc:ID><cbc:UUID>7</cbc:UUID></cac:AdditionalDocumentReference>',
  '  <cac:AdditionalDocumentReference>',
  '    <cbc:ID> QR  </cbc:ID><cac:Attachment><cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">AAAA</cbc:EmbeddedDocumentBinaryObject></cac:Attachment>',
  '  </cac:AdditionalDocumentReference>',
  '  <cac:AdditionalDocumentReference><cbc:ID>QRX</cbc:ID></cac:AdditionalDocumentReference>',
  '  <cac:Signature><cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID></cac:Signature>',
  '  <cac:Party xmlns:z="urn:z" z:b="2" z:a="1" b="4" a="3"><z:Inner xmlns:z="urn:z" xmlns:y="urn:y">t</z:Inner><Plain xmlns="">u<Deeper xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"/></Plain></cac:Party>',
  '</Invoice>',
  '<!-- trailing comment -->',
  '',
].join('\r\n');
const TRICKY_SDK_HASH = 'qberdZUbgkdUSvyqfq1IMyNJB8JKdx9wzu7I+lnYlKo=';

test('invoiceHash equals the official SDK hash for a non-canonical document', () => {
  assert.equal(invoiceHash(TRICKY), TRICKY_SDK_HASH);
  const canonical = canonicalInvoice(TRICKY);
  assert.ok(canonical.startsWith('<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" xmlns:cac='));
  assert.ok(!/UBLExtensions|cac:Signature|>AAAA<|comment|\r/.test(canonical));
  assert.ok(canonical.includes('<cbc:ID>QRX</cbc:ID>')); // only the reference whose ID is exactly QR is removed
  assert.ok(canonical.includes('<cbc:Empty></cbc:Empty>'));
  assert.ok(canonical.includes('cr&#xD;end'));
  assert.ok(canonical.includes('<cac:Party xmlns:z="urn:z" a="3" b="4" z:a="1" z:b="2"><z:Inner xmlns:y="urn:y">'));
});

test('invoiceHash is stable: generator output hashes as written, and presentation changes do not move it', () => {
  const xml = build();
  const hash = invoiceHash(xml);
  assert.equal(hash, crypto.createHash('sha256').update(xml, 'utf8').digest('base64')); // the generator already emits canonical form
  assert.equal(hash, generatorHash(xml));
  assert.equal(canonicalInvoice(xml), xml);
  assert.equal(Buffer.from(hash, 'base64').length, 32);
  assert.equal(invoiceHash(xml), hash);
  assert.equal(invoiceHash(`<?xml version="1.0" encoding="UTF-8"?>\r\n<!-- note -->\r\n${xml}\r\n`), hash);
  assert.equal(invoiceHash(xml.replace('<cbc:ProfileID>', '<!-- c --><cbc:ProfileID>').replace(' mimeCode="text/plain"', " mimeCode='text/plain'")), hash);
  assert.notEqual(invoiceHash(xml.replace('672.72', '672.73')), hash);
  assert.notEqual(invoiceHash(xml.replace('<cbc:ProfileID>', ' <cbc:ProfileID>')), hash); // whitespace between elements is content
  assert.throws(() => invoiceHash('<Other/>'), e => e instanceof ZatcaSigningError && e.code === 'NOT_AN_INVOICE');
  assert.throws(() => invoiceHash('<Invoice><a></Invoice>'), e => e.code === 'XML_PARSE');
  assert.throws(() => invoiceHash('<Invoice>a & b</Invoice>'), e => e.code === 'XML_PARSE');
});

test('phase2Qr round-trips all nine tags', () => {
  const publicKey = publicKeyDerOf(KEY);
  const certificateSignature = parseCertificate(CERT).signature;
  const input = { sellerName: 'مصنع الفاروق | AL FAROOQUE', vatNumber: '399999999900003', timestamp: '2026-12-10T12:15:00', total: '672.72', vatTotal: '87.75',
    invoiceHash: 'ZadSnNWwC8+izWclKcDVqdx2b626lX2Jp2gxIddgJ+Y=', signature: 'MEQCIHz8WtREoakMNiK/SzqoNez8CmXj9juolDkIFnK3RIH9AiAlciij4Oe06jAxrqhbWYmkE+4sdjNp0a7p8VznUMN4xg==', publicKey, certificateSignature };
  const qr = phase2Qr(input);
  assert.match(qr, /^[A-Za-z0-9+/]+={0,2}$/);
  assert.deepEqual(decodePhase2Qr(qr), input);
  // Wire format: tag, one length byte, value — in tag order.
  const bytes = Buffer.from(qr, 'base64');
  const name = Buffer.from(input.sellerName, 'utf8');
  assert.equal(bytes[0], 1);
  assert.equal(bytes[1], name.length);
  assert.ok(bytes.subarray(2, 2 + name.length).equals(name));
  assert.equal(bytes[2 + name.length], 2);
  assert.equal(bytes[3 + name.length], 15);
  // Standard documents carry tags 1-8 only.
  const eight = decodePhase2Qr(phase2Qr({ ...input, certificateSignature: null }));
  assert.deepEqual(Object.keys(eight), ['sellerName', 'vatNumber', 'timestamp', 'total', 'vatTotal', 'invoiceHash', 'signature', 'publicKey']);
  // A value of 128 bytes or more uses the BER long length form, as the SDK's TLV writer does.
  const long = 'م'.repeat(80); // 160 bytes
  const longQr = Buffer.from(phase2Qr({ ...input, sellerName: long }), 'base64');
  assert.deepEqual([...longQr.subarray(0, 3)], [1, 0x81, 160]);
  assert.equal(decodePhase2Qr(longQr.toString('base64')).sellerName, long);
  assert.throws(() => phase2Qr({ ...input, vatNumber: '' }), e => e.code === 'QR_FIELD_MISSING');
  assert.throws(() => phase2Qr({ ...input, publicKey: null }), e => e.code === 'QR_FIELD_MISSING');
  assert.throws(() => decodePhase2Qr(Buffer.from([1, 5, 65]).toString('base64')), e => e.code === 'QR_DECODE');
});

test('signInvoice produces a signed simplified invoice whose every part checks out', () => {
  const xml = build();
  const signed = sign(xml);
  const certificate = parseCertificate(CERT);
  assert.equal(signed.simplified, true);
  assert.equal(signed.signingTime, SIGNING_TIME);
  assert.equal(signed.invoiceHash, invoiceHash(xml));
  assert.equal(invoiceHash(signed.xml), signed.invoiceHash); // signing does not change the hash
  // The signature is ECDSA-SHA256 (DER) over the 32 hash bytes and verifies with the certificate's public key.
  const signature = Buffer.from(signed.signatureValue, 'base64');
  assert.equal(signature[0], 0x30);
  assert.ok(crypto.verify('sha256', Buffer.from(signed.invoiceHash, 'base64'), certificate.publicKey, signature));
  assert.ok(!crypto.verify('sha256', Buffer.from(signed.invoiceHash, 'base64'), parseCertificate(OTHER_CERT).publicKey, signature));
  // Structure: UBLExtensions first, then the body, with QR and cac:Signature just before the supplier.
  assert.ok(signed.xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2" '));
  assert.match(signed.xml, /<Invoice [^>]+><ext:UBLExtensions>\n/);
  assert.match(signed.xml, /<\/cac:AdditionalDocumentReference><cac:Signature>\n\s+<cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice<\/cbc:ID>\n\s+<cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades<\/cbc:SignatureMethod>\n<\/cac:Signature><cac:AccountingSupplierParty>/);
  assert.ok(signed.xml.includes(`<ds:DigestValue>${signed.invoiceHash}</ds:DigestValue>`));
  assert.ok(signed.xml.includes(`<ds:SignatureValue>${signed.signatureValue}</ds:SignatureValue>`));
  assert.ok(signed.xml.includes(`<ds:X509Certificate>${certificate.base64}</ds:X509Certificate>`));
  assert.ok(signed.xml.includes(`<xades:SigningTime>${SIGNING_TIME}</xades:SigningTime>`));
  assert.ok(signed.xml.includes('<ds:X509IssuerName>CN=TST-886431145-399999999900003, O=SYNTHETIC TEST ONLY, C=SA</ds:X509IssuerName>'));
  assert.ok(signed.xml.includes('<ds:X509SerialNumber>987654321012345678901234567890</ds:X509SerialNumber>'));
  assert.ok(signed.xml.includes(`<ds:DigestValue>${signed.signedPropertiesDigest}</ds:DigestValue>`));
  assert.ok(signed.xml.includes(`<cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${signed.qr}</cbc:EmbeddedDocumentBinaryObject>`));
  assert.ok(!signed.xml.includes('\r'));
  // Certificate digest: base64 of the hex SHA-256 of the certificate's base64 text.
  assert.equal(signed.certificateDigest, Buffer.from(crypto.createHash('sha256').update(certificate.base64).digest('hex')).toString('base64'));
  assert.equal(signed.certificateDigest, certificateDigest(certificate.base64));
  // Removing the three inserted parts gives back the unsigned document byte for byte.
  const stripped = signed.xml.replace(/^<\?xml[^>]*\?>\n/, '').replace(/<ext:UBLExtensions>[\s\S]*<\/ext:UBLExtensions>/, '')
    .replace(/<cac:AdditionalDocumentReference>\s*<cbc:ID>QR<[\s\S]*?<\/cac:AdditionalDocumentReference>/, '').replace(/<cac:Signature>[\s\S]*?<\/cac:Signature>/, '');
  assert.equal(stripped, xml);
  // QR: nine tags, tied to this document, signature and certificate.
  const qr = decodePhase2Qr(signed.qr);
  assert.deepEqual({ ...qr, publicKey: null, certificateSignature: null }, { sellerName: 'SYNTHETIC TEST SELLER CO', vatNumber: '399999999900003', timestamp: '2026-12-10T12:15:00',
    total: '672.72', vatTotal: '87.75', invoiceHash: signed.invoiceHash, signature: signed.signatureValue, publicKey: null, certificateSignature: null });
  assert.ok(qr.publicKey.equals(certificate.publicKeyDer));
  assert.ok(qr.certificateSignature.equals(certificate.signature));
  assert.deepEqual(verifySignedInvoice({ xml: signed.xml, certificatePem: CERT }).errors, []);
  assert.equal(verifySignedInvoice({ xml: signed.xml }).valid, true);
});

test('everything except the ECDSA signature bytes is deterministic for a fixed key, certificate and signing time', () => {
  const xml = build();
  const a = sign(xml);
  const b = sign(xml);
  for (const key of ['invoiceHash', 'signingTime', 'certificateDigest', 'signedPropertiesDigest', 'simplified']) assert.equal(a[key], b[key], key);
  const mask = s => s.xml.replace(s.signatureValue, 'SIG').replace(s.qr, 'QR');
  assert.equal(mask(a), mask(b));
  assert.notEqual(sign(xml, { signingTime: '2026-12-10T12:00:01' }).signedPropertiesDigest, a.signedPropertiesDigest);
  // A Date is written as Saudi local time (UTC+3), matching cbc:IssueTime.
  assert.equal(sign(xml, { signingTime: new Date('2026-12-10T22:30:05Z') }).signingTime, '2026-12-11T01:30:05');
  assert.match(sign(xml, { signingTime: undefined }).signingTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
  assert.throws(() => sign(xml, { signingTime: '10/12/2026' }), e => e.code === 'INVALID_SIGNING_TIME');
});

test('all six document kinds sign and verify; standard documents carry eight QR tags, simplified nine', () => {
  const kinds = [
    ['simplified invoice', {}, '388', '0200000', 9],
    ['simplified credit note', { kind: 'credit_note', number: 'CN-SYN-00002', ...note }, '381', '0200000', 9],
    ['simplified debit note', { kind: 'debit_note', number: 'DN-SYN-00003', ...note }, '383', '0200000', 9],
    ['standard invoice', { number: 'INV-SYN-00004', ...standard }, '388', '0100000', 8],
    ['standard credit note', { kind: 'credit_note', number: 'CN-SYN-00005', ...standard, ...note }, '381', '0100000', 8],
    ['standard debit note', { kind: 'debit_note', number: 'DN-SYN-00006', ...standard, ...note }, '383', '0100000', 8],
  ];
  let pih = INITIAL_PIH;
  kinds.forEach(([label, over, typeCode, typeName, tags], index) => {
    const xml = build(over, { icv: index + 1, pih });
    assert.ok(xml.includes(`<cbc:InvoiceTypeCode name="${typeName}">${typeCode}</cbc:InvoiceTypeCode>`), label);
    const signed = sign(xml);
    assert.ok(signed.xml.includes(pih), `${label} carries the previous hash`);
    assert.equal(signed.simplified, tags === 9, label);
    assert.equal(Object.keys(decodePhase2Qr(signed.qr)).length, tags, label);
    assert.deepEqual(verifySignedInvoice({ xml: signed.xml, certificatePem: CERT }).errors, [], label);
    pih = signed.invoiceHash; // the next document's PIH
  });
});

test('a wrong key is refused when signing and detected when verifying', () => {
  const xml = build();
  // The private key must belong to the certificate.
  assert.throws(() => sign(xml, { privateKeyPem: OTHER_KEY }), e => e instanceof ZatcaSigningError && e.code === 'KEY_CERTIFICATE_MISMATCH');
  const p256 = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ format: 'pem', type: 'pkcs8' });
  assert.throws(() => sign(xml, { privateKeyPem: p256 }), e => e.code === 'UNSUPPORTED_KEY');
  assert.throws(() => sign(xml, { certificatePem: 'AAAA' }), e => e.code === 'INVALID_CERTIFICATE');
  // A signature value made by another key over the same hash does not verify, even with a consistent QR.
  const signed = sign(xml);
  const foreign = crypto.sign('sha256', Buffer.from(signed.invoiceHash, 'base64'), crypto.createPrivateKey(OTHER_KEY)).toString('base64');
  const qr = phase2Qr({ ...decodePhase2Qr(signed.qr), signature: foreign });
  const forged = signed.xml.replace(signed.signatureValue, foreign).replace(signed.qr, qr);
  assert.deepEqual(codes(verifySignedInvoice({ xml: forged, certificatePem: CERT })), ['signatureValue']);
  // A document signed correctly with a different certificate is not the expected one.
  const others = signInvoice({ xml, privateKeyPem: OTHER_KEY, certificatePem: OTHER_CERT, signingTime: SIGNING_TIME });
  assert.equal(verifySignedInvoice({ xml: others.xml }).valid, true);
  assert.deepEqual(codes(verifySignedInvoice({ xml: others.xml, certificatePem: CERT })), ['certificate']);
});

test('any change after signing is detected', () => {
  const signed = sign(build());
  const verify = xml => codes(verifySignedInvoice({ xml, certificatePem: CERT }));
  assert.deepEqual(verify(signed.xml), []);
  const amount = verify(signed.xml.replace('<cbc:PayableAmount currencyID="SAR">672.72', '<cbc:PayableAmount currencyID="SAR">1.00'));
  for (const code of ['invoiceSignedDataDigestValue', 'signatureValue', 'hashedXml', 'total']) assert.ok(amount.includes(code), code);
  assert.deepEqual(verify(signed.xml.replace(`<xades:SigningTime>${SIGNING_TIME}`, '<xades:SigningTime>2026-12-10T12:00:01')), ['xadesSignedPropertiesDigestValue']);
  assert.ok(verify(signed.xml.replace('<ds:X509SerialNumber>9876', '<ds:X509SerialNumber>1876')).includes('X509SerialNumber'));
  assert.ok(verify(signed.xml.replace('<ds:X509IssuerName>CN=TST', '<ds:X509IssuerName>CN=XXX')).includes('X509IssuerName'));
  const qr = decodePhase2Qr(signed.qr);
  assert.deepEqual(verify(signed.xml.replace(signed.qr, phase2Qr({ ...qr, sellerName: 'SOMEONE ELSE' }))), ['sellerName']);
  assert.deepEqual(verify(signed.xml.replace(signed.qr, phase2Qr({ ...qr, certificateSignature: null }))), ['certificate signature']);
  assert.deepEqual(verify(signed.xml.replace(signed.qr, 'AQ==')), ['QRCODE_INVALID']);
  assert.equal(verifySignedInvoice({ xml: build() }).valid, false); // an unsigned document does not verify
});

test('signInvoice refuses documents it must not sign', () => {
  const xml = build();
  const signed = sign(xml);
  assert.throws(() => sign(signed.xml), e => e.code === 'ALREADY_SIGNED');
  assert.throws(() => sign(xml.replace(' xmlns:ext="urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2"', '')), e => e.code === 'NAMESPACE_MISSING');
  assert.throws(() => sign(xml.replace(/<cbc:IssueTime>[^<]*<\/cbc:IssueTime>/, '')), e => e.code === 'INVOICE_FIELD_MISSING');
  assert.throws(() => sign(xml.replace(/<cac:AccountingSupplierParty>[\s\S]*<\/cac:AccountingSupplierParty>/, '')), e => e.code === 'INVOICE_FIELD_MISSING');
  assert.throws(() => sign('<Other xmlns="urn:x"/>'), e => e.code === 'NOT_AN_INVOICE');
  assert.throws(() => sign('<Invoice'), e => e.code === 'XML_PARSE');
});
test('customer QR is bound to production, exact document, status, mode and returned XML', async () => {
  const { customerQr } = require('./zatcaSigner');
  for (const kind of ['invoice', 'credit_note', 'debit_note']) for (const b2b of [false,true]) {
    const signed = sign(build({ ...(b2b ? standard : {}), ...(kind === 'invoice' ? {} : note), kind }));
    const ref = { invoiceId: 'inv', noteId: kind === 'invoice' ? null : 'note' };
    const row = { id: 's', invoice_id: 'inv', note_id: ref.noteId, document_type: kind, document_uuid: doc().uuid,
      environment: 'production', status: 'accepted_with_warnings', invoice_hash: signed.invoiceHash,
      mode: b2b ? 'clearance' : 'reporting', qr: b2b ? 'ignore-local' : signed.qr };
    const store = { documentStatus: async () => ({ eligible: true, environment: 'production', submission: row, document: { kind } }),
      xmlOf: async (id, type) => { assert.equal(type, b2b ? 'cleared' : 'signed'); return { xml: signed.xml }; } };
    assert.equal(await customerQr(store, ref), signed.qr);
    for (const [key, val] of Object.entries({ environment: 'sandbox', status: 'queued', invoice_id: 'other', note_id: 'other', mode: 'compliance', invoice_hash: 'wrong', document_uuid: 'wrong' })) {
      const before = row[key]; row[key] = val;
      assert.equal(await customerQr(store, ref), null);
      row[key] = before;
    }
  }
});

'use strict';

/* ZATCA Phase 2 cryptographic primitives: secp256k1 keys, the PKCS#10 certificate signing request ZATCA's onboarding
   expects, and the small DER reader/writer both need. Node `crypto` only — no network, nothing is sent to ZATCA.

   Node has no CSR builder and WebCrypto has no secp256k1, so the CSR is DER-encoded here. Its layout was checked
   against the CSR that the official SDK (238-R3.4.9, `fatoora -csr`) produces from the same configuration: with the
   same private key the CertificationRequestInfo is byte-identical.

   Secrets at rest (the private key, the CSID secret): use encryptSecrets / decryptSecrets from
   apps/shared/integrationPlatform.js (AES-256-GCM keyed by INTEGRATION_ENCRYPTION_KEY, already used by lib/whatsapp.js).
   They are deliberately not duplicated here. */

const crypto = require('crypto');

class ZatcaCryptoError extends Error {
  constructor(message, code, field) {
    super(message);
    this.name = 'ZatcaCryptoError';
    this.code = code;
    if (field) this.field = field;
  }
}

/* ---------- DER writer ---------- */

function derLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}
function encodeOid(dotted) {
  const arcs = String(dotted).split('.').map(Number);
  if (arcs.length < 2 || arcs.some(a => !Number.isInteger(a) || a < 0)) throw new ZatcaCryptoError(`Invalid OID ${dotted}`, 'DER_ENCODE');
  const bytes = [];
  [arcs[0] * 40 + arcs[1], ...arcs.slice(2)].forEach(arc => {
    const chunk = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) chunk.unshift((v & 0x7f) | 0x80);
    bytes.push(...chunk);
  });
  return tlv(0x06, Buffer.from(bytes));
}
/* Non-negative INTEGER from a number, bigint or big-endian magnitude bytes. */
function encodeInteger(value) {
  let bytes;
  if (Buffer.isBuffer(value)) bytes = Buffer.from(value);
  else {
    let hex = BigInt(value).toString(16);
    if (hex.length % 2) hex = `0${hex}`;
    bytes = Buffer.from(hex, 'hex');
  }
  let i = 0;
  while (i < bytes.length - 1 && bytes[i] === 0) i++;
  bytes = bytes.subarray(i);
  if (bytes[0] & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}
const der = {
  tlv,
  seq: (...parts) => tlv(0x30, ...parts),
  set: (...parts) => tlv(0x31, ...parts),
  oid: encodeOid,
  int: encodeInteger,
  utf8: text => tlv(0x0c, Buffer.from(String(text), 'utf8')),
  printable: text => tlv(0x13, Buffer.from(String(text), 'latin1')),
  octet: bytes => tlv(0x04, bytes),
  bitString: bytes => tlv(0x03, Buffer.from([0]), bytes),
  context: (n, ...parts) => tlv(0xa0 | n, ...parts), // constructed, context-specific
  utcTime: date => tlv(0x17, Buffer.from(`${new Date(date).toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`, 'latin1')),
};

/* ---------- DER reader ---------- */

function readNode(buf, pos, limit) {
  if (pos + 2 > limit) throw new ZatcaCryptoError('Truncated DER header.', 'DER_DECODE');
  const tag = buf[pos];
  if ((tag & 0x1f) === 0x1f) throw new ZatcaCryptoError('High-tag-number DER form is not supported.', 'DER_DECODE');
  let length = buf[pos + 1];
  let header = 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || pos + 2 + count > limit) throw new ZatcaCryptoError('Unsupported DER length.', 'DER_DECODE');
    length = 0;
    for (let i = 0; i < count; i++) length = length * 256 + buf[pos + 2 + i];
    header = 2 + count;
  }
  const end = pos + header + length;
  if (end > limit) throw new ZatcaCryptoError('DER value runs past its container.', 'DER_DECODE');
  const node = { tag, start: pos, end, value: buf.subarray(pos + header, end), raw: buf.subarray(pos, end) };
  if (tag & 0x20) {
    node.children = [];
    for (let p = pos + header; p < end;) { const child = readNode(buf, p, end); node.children.push(child); p = child.end; }
  }
  return node;
}
/* Decodes exactly one DER value; trailing bytes are an error. */
function derDecode(buffer) {
  const node = readNode(buffer, 0, buffer.length);
  if (node.end !== buffer.length) throw new ZatcaCryptoError('Trailing bytes after DER value.', 'DER_DECODE');
  return node;
}
function decodeOid(node) {
  if (!node || node.tag !== 0x06 || !node.value.length) throw new ZatcaCryptoError('Expected an OBJECT IDENTIFIER.', 'DER_DECODE');
  const arcs = [];
  let value = 0;
  for (const byte of node.value) {
    value = value * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) { arcs.push(value); value = 0; }
  }
  const first = arcs.shift();
  const top = first < 40 ? 0 : first < 80 ? 1 : 2;
  return [top, first - top * 40, ...arcs].join('.');
}
/* Text of a directory-string value; null when the value is not a string type. */
function decodeString(node) {
  switch (node.tag) {
    case 0x0c: return node.value.toString('utf8');
    case 0x13: case 0x14: case 0x16: case 0x1b: return node.value.toString('latin1');
    case 0x1e: return Buffer.from(node.value).swap16().toString('utf16le');
    default: return null;
  }
}

/* ---------- PEM ---------- */

function pemBody(text) {
  return String(text ?? '').replace(/-----(BEGIN|END)[^-]*-----/g, '').replace(/\s+/g, '');
}
function pemToDer(text) {
  const body = pemBody(text);
  if (!body || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) throw new ZatcaCryptoError('Not a PEM / base64 DER value.', 'PEM_DECODE');
  return Buffer.from(body, 'base64');
}
function derToPem(buffer, label) {
  return `-----BEGIN ${label}-----\n${buffer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
}

/* ---------- Keys ---------- */

const CURVE = 'secp256k1';

/* Accepts a KeyObject, PKCS#8 PEM ("PRIVATE KEY"), SEC1 PEM ("EC PRIVATE KEY"), or the bare base64 body the ZATCA SDK
   writes without -pem. Only secp256k1 is accepted. The key itself never appears in an error message. */
function loadPrivateKey(input) {
  let key = null;
  if (input instanceof crypto.KeyObject) key = input;
  else {
    const text = String(input ?? '');
    try { if (text.includes('-----BEGIN')) key = crypto.createPrivateKey(text); } catch { key = null; }
    if (!key) {
      let bytes;
      try { bytes = pemToDer(text); } catch { throw new ZatcaCryptoError('Private key is not valid PEM.', 'INVALID_PRIVATE_KEY'); }
      for (const type of ['pkcs8', 'sec1']) {
        try { key = crypto.createPrivateKey({ key: bytes, format: 'der', type }); break; } catch { key = null; }
      }
    }
  }
  if (!key || key.type !== 'private') throw new ZatcaCryptoError('Private key could not be read.', 'INVALID_PRIVATE_KEY');
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== CURVE) {
    throw new ZatcaCryptoError('ZATCA requires an EC private key on curve secp256k1.', 'UNSUPPORTED_KEY');
  }
  return key;
}
function publicKeyDerOf(privateKey) {
  return crypto.createPublicKey(loadPrivateKey(privateKey)).export({ format: 'der', type: 'spki' });
}

/* New secp256k1 pair. privateKeyPem is PKCS#8; publicKeyDer is the SubjectPublicKeyInfo (the QR tag 8 form). */
function generateKeyPair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: CURVE });
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    publicKeyPem: publicKey.export({ format: 'pem', type: 'spki' }),
    publicKeyDer: publicKey.export({ format: 'der', type: 'spki' }),
  };
}

/* ---------- CSR ---------- */

const OID = {
  countryName: '2.5.4.6', organizationalUnitName: '2.5.4.11', organizationName: '2.5.4.10', commonName: '2.5.4.3',
  surname: '2.5.4.4', userId: '0.9.2342.19200300.100.1.1', title: '2.5.4.12', registeredAddress: '2.5.4.26', businessCategory: '2.5.4.15',
  extensionRequest: '1.2.840.113549.1.9.14', certificateTemplateName: '1.3.6.1.4.1.311.20.2', subjectAltName: '2.5.29.17',
  ecdsaWithSha256: '1.2.840.10045.4.3.2', ecPublicKey: '1.2.840.10045.2.1', secp256k1: '1.3.132.0.10',
};
const OID_NAME = Object.fromEntries(Object.entries(OID).map(([name, oid]) => [oid, name]));

/* certificateTemplateName per ZATCA environment (the SDK's -nonprod, -sim and default flags). */
const CSR_TEMPLATE_NAMES = { sandbox: 'TSTZATCA-Code-Signing', simulation: 'PREZATCA-Code-Signing', production: 'ZATCA-Code-Signing' };

const CSR_SPECIAL = /[!@#$%&*_<]/; // the SDK's specialCharacterRegex
function validateCsrFields(f) {
  const fail = (field, message) => { throw new ZatcaCryptoError(message, 'INVALID_CSR_FIELD', field); };
  const text = name => String(f?.[name] ?? '').trim();
  for (const name of ['commonName', 'serialNumber', 'organizationIdentifier', 'organizationUnitName', 'organizationName', 'countryName', 'invoiceType', 'locationAddress', 'industryBusinessCategory']) {
    if (!text(name)) fail(name, `${name} is required for the ZATCA CSR.`);
  }
  if (text('serialNumber').includes('=') || !/^1-(.+)\|2-(.+)\|3-(.+)$/.test(text('serialNumber'))) fail('serialNumber', 'serialNumber must look like 1-<solution>|2-<model>|3-<serial> and must not contain "=".');
  const vat = text('organizationIdentifier');
  if (!/^3\d{13}3$/.test(vat)) fail('organizationIdentifier', 'organizationIdentifier must be the 15-digit VAT number, starting and ending with 3.');
  // A VAT group member (11th digit 1) is onboarded with its own 10-digit TIN as the organization unit.
  if (vat[10] === '1' && !/^\d{10}$/.test(text('organizationUnitName'))) fail('organizationUnitName', 'For a VAT group, organizationUnitName must be the 10-digit TIN of the group member.');
  if (!/^[A-Za-z]{2}$/.test(text('countryName'))) fail('countryName', 'countryName must be a 2-letter country code.');
  if (!/^[01]{4}$/.test(text('invoiceType'))) fail('invoiceType', 'invoiceType must be 4 digits of 0/1 (e.g. 1100 = standard + simplified).');
  for (const name of ['commonName', 'organizationUnitName', 'organizationName', 'locationAddress', 'industryBusinessCategory']) {
    if (CSR_SPECIAL.test(text(name))) fail(name, `${name} must not contain any of ! @ # $ % & * _ <`);
  }
  if (!Object.prototype.hasOwnProperty.call(CSR_TEMPLATE_NAMES, f.environment)) fail('environment', 'environment must be sandbox, simulation or production.');
  return Object.fromEntries(Object.keys(f).map(k => [k, typeof f[k] === 'string' ? f[k].trim() : f[k]]));
}

const rdn = (oid, value) => der.set(der.seq(der.oid(oid), value));

/* PKCS#10 CSR exactly as the ZATCA SDK builds it:
   subject C (PrintableString), OU, O, CN (UTF8String); requested extensions certificateTemplateName
   (1.3.6.1.4.1.311.20.2, a UTF8String naming the environment template) and subjectAltName with one directoryName
   carrying SN (2.5.4.4) = serial number, UID = VAT number, title = invoice type, registeredAddress = location and
   businessCategory = industry; signed ecdsa-with-SHA256. Returns PEM. */
function buildCsr(fields, privateKeyPem) {
  const f = validateCsrFields(fields);
  const privateKey = loadPrivateKey(privateKeyPem);
  const subject = der.seq(
    rdn(OID.countryName, der.printable(f.countryName.toUpperCase())),
    rdn(OID.organizationalUnitName, der.utf8(f.organizationUnitName)),
    rdn(OID.organizationName, der.utf8(f.organizationName)),
    rdn(OID.commonName, der.utf8(f.commonName)),
  );
  const directoryName = der.seq(
    rdn(OID.surname, der.utf8(f.serialNumber)),
    rdn(OID.userId, der.utf8(f.organizationIdentifier)),
    rdn(OID.title, der.utf8(f.invoiceType)),
    rdn(OID.registeredAddress, der.utf8(f.locationAddress)),
    rdn(OID.businessCategory, der.utf8(f.industryBusinessCategory)),
  );
  const extensions = der.seq(
    der.seq(der.oid(OID.certificateTemplateName), der.octet(der.utf8(CSR_TEMPLATE_NAMES[f.environment]))),
    der.seq(der.oid(OID.subjectAltName), der.octet(der.seq(der.context(4, directoryName)))),
  );
  const info = der.seq(
    der.int(0),
    subject,
    publicKeyDerOf(privateKey),
    der.context(0, der.seq(der.oid(OID.extensionRequest), der.set(extensions))),
  );
  const signature = crypto.sign('sha256', info, privateKey); // DER-encoded ECDSA (r, s)
  const csr = der.seq(info, der.seq(der.oid(OID.ecdsaWithSha256)), der.bitString(signature));
  return derToPem(csr, 'CERTIFICATE REQUEST');
}

function decodeName(node) {
  return (node.children || []).flatMap(set => (set.children || []).map(ava => {
    const oid = decodeOid(ava.children[0]);
    return { oid, name: OID_NAME[oid] || oid, value: decodeString(ava.children[1]), tag: ava.children[1].tag, raw: ava.children[1].raw };
  }));
}

/* Decodes a CSR (PEM or base64 DER) back into its fields. */
function parseCsr(pem) {
  const root = derDecode(pemToDer(pem));
  const [info, algorithm, signature] = root.children || [];
  if (root.tag !== 0x30 || !info?.children || !algorithm?.children || signature?.tag !== 0x03) throw new ZatcaCryptoError('Not a PKCS#10 certificate request.', 'INVALID_CSR');
  const [version, subject, spki, attributes] = info.children;
  const out = {
    version: version.value.readUIntBE(0, version.value.length),
    subject: decodeName(subject),
    publicKeyDer: Buffer.from(spki.raw),
    publicKeyAlgorithm: decodeOid(spki.children[0].children[0]),
    curve: decodeOid(spki.children[0].children[1]),
    signatureAlgorithm: decodeOid(algorithm.children[0]),
    signature: Buffer.from(signature.value.subarray(1)),
    certificationRequestInfo: Buffer.from(info.raw),
    templateName: null, subjectAltName: [], extensions: [],
  };
  for (const attribute of attributes?.children || []) {
    if (decodeOid(attribute.children[0]) !== OID.extensionRequest) continue;
    for (const extension of attribute.children[1].children[0].children) {
      const oid = decodeOid(extension.children[0]);
      const inner = derDecode(extension.children[extension.children.length - 1].value);
      out.extensions.push(oid);
      if (oid === OID.certificateTemplateName) out.templateName = decodeString(inner);
      if (oid === OID.subjectAltName) {
        const directory = (inner.children || []).find(general => general.tag === 0xa4);
        if (directory) out.subjectAltName = decodeName(directory.children[0]);
      }
    }
  }
  return out;
}

/* True when the CSR's self-signature verifies with the public key it carries. */
function verifyCsr(pem) {
  const csr = parseCsr(pem);
  const publicKey = crypto.createPublicKey({ key: csr.publicKeyDer, format: 'der', type: 'spki' });
  return crypto.verify('sha256', csr.certificationRequestInfo, publicKey, csr.signature);
}

/* The compliance-CSID API takes the PEM text itself base64-encoded (what the SDK writes without -pem). */
function csrToBase64(pem) {
  return Buffer.from(String(pem).trim(), 'utf8').toString('base64');
}

/* ---------- X.509 (read only) ---------- */

/* Keywords java.security.cert.X509Certificate#getIssuerDN().getName() prints; anything else is "OID.<dotted>". */
const JAVA_DN_KEYWORD = {
  '2.5.4.3': 'CN', '2.5.4.6': 'C', '2.5.4.7': 'L', '2.5.4.8': 'ST', '2.5.4.10': 'O', '2.5.4.11': 'OU', '2.5.4.12': 'T',
  '1.3.6.1.4.1.42.2.11.2.1': 'IP', '2.5.4.9': 'STREET', '0.9.2342.19200300.100.1.25': 'DC', '2.5.4.46': 'DNQ', '2.5.4.4': 'SURNAME',
  '2.5.4.42': 'GIVENNAME', '2.5.4.43': 'INITIALS', '2.5.4.44': 'GENERATION', '1.2.840.113549.1.9.1': 'EMAILADDRESS',
  '0.9.2342.19200300.100.1.1': 'UID', '2.5.4.5': 'SERIALNUMBER',
};
function javaDnValue(ava) {
  if (ava.value === null) return `#${ava.raw.toString('hex')}`;
  const escapees = ',+=\n<>#;\\"';
  const text = ava.value;
  const alreadyQuoted = text.length > 1 && text.startsWith('"') && text.endsWith('"');
  let out = '';
  let quote = false;
  let previousWhite = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (alreadyQuoted && (i === 0 || i === text.length - 1)) { out += c; continue; }
    if (/[A-Za-z0-9 '()+,\-./:=?]/.test(c) || escapees.includes(c)) {
      const white = c === ' ' || c === '\n';
      if ((i === 0 && white) || escapees.includes(c)) quote = true;
      if (white) { if (previousWhite) quote = true; previousWhite = true; } else { if (c === '"' || c === '\\') out += '\\'; previousWhite = false; }
      out += c;
    } else { previousWhite = false; out += c; }
  }
  if (/[ \n]$/.test(out)) quote = true;
  return !alreadyQuoted && quote ? `"${out}"` : out;
}
/* Issuer in the form the ZATCA SDK writes to ds:X509IssuerName and compares on validation: Java's default
   X500Name string — RDNs most-specific first, joined by ", ". */
function javaDistinguishedName(nameNode) {
  return (nameNode.children || []).slice().reverse().map(set => set.children.map(avaNode => {
    const oid = decodeOid(avaNode.children[0]);
    const ava = { value: decodeString(avaNode.children[1]), raw: avaNode.children[1].raw };
    return `${JAVA_DN_KEYWORD[oid] || `OID.${oid}`}=${javaDnValue(ava)}`;
  }).join(' + ')).join(', ');
}

/* Reads the fields signing needs from a certificate (PEM, or the bare base64 body ZATCA returns). */
function parseCertificate(pemOrBase64) {
  let derBytes;
  let root;
  try { derBytes = pemToDer(pemOrBase64); root = derDecode(derBytes); } catch { throw new ZatcaCryptoError('Certificate is not valid PEM / base64 DER.', 'INVALID_CERTIFICATE'); }
  const [tbs, , signature] = root.children || [];
  if (!tbs?.children || signature?.tag !== 0x03) throw new ZatcaCryptoError('Certificate is not an X.509 certificate.', 'INVALID_CERTIFICATE');
  const at = tbs.children[0].tag === 0xa0 ? 1 : 0; // optional [0] version
  const [serial, , issuer, , subject, spki] = tbs.children.slice(at);
  if (serial?.tag !== 0x02 || !issuer?.children || !spki?.children) throw new ZatcaCryptoError('Certificate is not an X.509 certificate.', 'INVALID_CERTIFICATE');
  let publicKey;
  try { publicKey = crypto.createPublicKey({ key: Buffer.from(spki.raw), format: 'der', type: 'spki' }); } catch { throw new ZatcaCryptoError('Certificate public key could not be read.', 'INVALID_CERTIFICATE'); }
  return {
    der: derBytes,
    base64: derBytes.toString('base64'),
    serialNumber: BigInt(`0x${serial.value.toString('hex')}`).toString(10),
    issuerName: javaDistinguishedName(issuer),
    subjectName: javaDistinguishedName(subject),
    publicKeyDer: Buffer.from(spki.raw),
    publicKey,
    tbsCertificate: Buffer.from(tbs.raw),
    signature: Buffer.from(signature.value.subarray(1)),
  };
}

/* A self-signed secp256k1 certificate for automated tests and offline SDK checks ONLY. It is not a ZATCA CSID:
   ZATCA never issued it and will reject anything signed with it. Returns PEM. */
function buildSelfSignedTestCertificate({ privateKeyPem, commonName = 'SYNTHETIC TEST ONLY', organizationName = 'SYNTHETIC TEST ONLY', serialNumber = 1n, notBefore = '2026-01-01T00:00:00Z', notAfter = '2036-01-01T00:00:00Z' }) {
  const privateKey = loadPrivateKey(privateKeyPem);
  const name = der.seq(rdn(OID.countryName, der.printable('SA')), rdn(OID.organizationName, der.utf8(organizationName)), rdn(OID.commonName, der.utf8(commonName)));
  const algorithm = der.seq(der.oid(OID.ecdsaWithSha256));
  const tbs = der.seq(der.context(0, der.int(2)), der.int(serialNumber), algorithm, name, der.seq(der.utcTime(notBefore), der.utcTime(notAfter)), name, publicKeyDerOf(privateKey));
  return derToPem(der.seq(tbs, algorithm, der.bitString(crypto.sign('sha256', tbs, privateKey))), 'CERTIFICATE');
}

module.exports = {
  ZatcaCryptoError, CSR_TEMPLATE_NAMES, OID,
  generateKeyPair, loadPrivateKey, publicKeyDerOf,
  buildCsr, parseCsr, verifyCsr, csrToBase64,
  parseCertificate, buildSelfSignedTestCertificate,
  der, derDecode, decodeOid, decodeString, pemToDer, derToPem,
};

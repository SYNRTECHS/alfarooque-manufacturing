'use strict';

/* ZATCA Phase 2 signing: invoice hash, XAdES signature block, cryptographic stamp and the 9-tag QR.
   Pure functions over strings — nothing is sent to ZATCA, nothing is persisted, and nothing here decides whether a
   document may be issued (that stays with the caller and acc_settings).

   Every step mirrors what the official SDK (238-R3.4.9) does, and the result is checked with that SDK
   (`fatoora -generateHash`, `fatoora -validate`):
     - invoice hash: remove ext:UBLExtensions, cac:Signature and the QR cac:AdditionalDocumentReference, canonicalise
       (C14N 1.1), SHA-256, base64;
     - signature value: ECDSA-SHA256 (DER) over the 32 hash bytes, with the secp256k1 key of the certificate;
     - certificate digest: base64 of the hex SHA-256 of the certificate's base64 text;
     - signed-properties digest: base64 of the hex SHA-256 of the xades:SignedProperties element as the SDK
       serialises it on its own (namespace declarations on the element and on each ds: child), which is why the
       block below keeps the SDK's exact whitespace;
     - QR: BER-TLV tags 1-8, plus tag 9 (the certificate's own signature) on simplified documents. */

const crypto = require('crypto');
const { loadPrivateKey, parseCertificate } = require('./zatcaCrypto');

class ZatcaSigningError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'ZatcaSigningError';
    this.code = code;
  }
}

const NS = {
  cac: 'urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2',
  cbc: 'urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2',
  ext: 'urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2',
  ds: 'http://www.w3.org/2000/09/xmldsig#',
  xades: 'http://uri.etsi.org/01903/v1.3.2#',
};

/* ---------- Minimal XML reader (what canonicalisation and field lookup need) ---------- */

const ENTITY = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
function decodeEntities(text) {
  return text.replace(/&([^;&]*);?/g, (match, body) => {
    if (!match.endsWith(';')) throw new ZatcaSigningError('Invalid XML: unescaped "&".', 'XML_PARSE');
    if (Object.prototype.hasOwnProperty.call(ENTITY, body)) return ENTITY[body];
    const ref = /^#x([0-9a-fA-F]+)$/.exec(body) || /^#([0-9]+)$/.exec(body);
    if (!ref) throw new ZatcaSigningError(`Invalid XML: unsupported entity &${body};`, 'XML_PARSE');
    return String.fromCodePoint(parseInt(ref[1], body[1] === 'x' ? 16 : 10));
  });
}

/* Parses a document into { name, prefix, local, attrs, ns (in-scope prefix -> URI), children, start, openEnd, end }
   element nodes and string text nodes. Offsets refer to the returned `source` (line endings normalised to LF, as an
   XML parser reports them). Comments are dropped; DTDs and processing instructions are rejected. */
function parseXml(input) {
  const source = String(input ?? '').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const fail = (message, at) => { throw new ZatcaSigningError(`Invalid XML at offset ${at}: ${message}`, 'XML_PARSE'); };
  const stack = [];
  let root = null;
  let i = 0;
  const addText = text => {
    const parent = stack[stack.length - 1];
    if (!parent) { if (text.trim()) fail('text outside the root element', i); return; }
    const last = parent.children.length - 1;
    if (typeof parent.children[last] === 'string') parent.children[last] += text; else parent.children.push(text);
  };
  while (i < source.length) {
    if (source[i] !== '<') {
      const next = source.indexOf('<', i);
      const end = next < 0 ? source.length : next;
      addText(stack.length ? decodeEntities(source.slice(i, end)) : source.slice(i, end));
      i = end;
    } else if (source.startsWith('<!--', i)) {
      const end = source.indexOf('-->', i + 4);
      if (end < 0) fail('unterminated comment', i);
      i = end + 3;
    } else if (source.startsWith('<![CDATA[', i)) {
      const end = source.indexOf(']]>', i + 9);
      if (end < 0 || !stack.length) fail('misplaced CDATA section', i);
      addText(source.slice(i + 9, end));
      i = end + 3;
    } else if (source.startsWith('<?', i)) {
      const end = source.indexOf('?>', i);
      if (end < 0 || i !== 0 || !/^<\?xml[\s?]/.test(source.slice(i, i + 6))) fail('processing instructions are not supported', i);
      i = end + 2;
    } else if (source.startsWith('<!', i)) {
      fail('DTDs are not supported', i);
    } else if (source[i + 1] === '/') {
      const end = source.indexOf('>', i);
      const node = stack.pop();
      if (end < 0 || !node || source.slice(i + 2, end).trim() !== node.name) fail('mismatched end tag', i);
      node.end = end + 1;
      i = end + 1;
    } else {
      const head = /^<([^\s/>=<&"']+)/.exec(source.slice(i, i + 512));
      if (!head) fail('malformed start tag', i);
      const node = { name: head[1], attrs: [], children: [], start: i, openEnd: -1, end: -1, ns: null };
      let p = i + head[0].length;
      const declared = {};
      for (;;) {
        while (/\s/.test(source[p] || '')) p++;
        if (source[p] === '>') { p++; break; }
        if (source[p] === '/' && source[p + 1] === '>') { p += 2; node.selfClosed = true; break; }
        const attr = /^([^\s/>=<&"']+)\s*=\s*(["'])/.exec(source.slice(p, p + 512));
        if (!attr) fail('malformed attribute', p);
        const from = p + attr[0].length;
        const to = source.indexOf(attr[2], from);
        if (to < 0) fail('unterminated attribute value', p);
        const raw = source.slice(from, to);
        if (raw.includes('<')) fail('"<" in attribute value', p);
        const value = decodeEntities(raw.replace(/[\t\n]/g, ' ')); // attribute-value normalisation
        if (attr[1] === 'xmlns') declared[''] = value;
        else if (attr[1].startsWith('xmlns:')) declared[attr[1].slice(6)] = value;
        else node.attrs.push({ name: attr[1], value });
        p = to + 1;
      }
      const parent = stack[stack.length - 1];
      node.ns = { ...(parent ? parent.ns : {}), ...declared };
      const colon = node.name.indexOf(':');
      node.prefix = colon < 0 ? '' : node.name.slice(0, colon);
      node.local = colon < 0 ? node.name : node.name.slice(colon + 1);
      node.uri = node.ns[node.prefix] || '';
      if (node.prefix && !node.uri) fail(`undeclared namespace prefix "${node.prefix}"`, i);
      node.openEnd = p;
      if (parent) parent.children.push(node);
      else if (root) fail('more than one root element', i);
      else root = node;
      if (node.selfClosed) node.end = p; else stack.push(node);
      i = p;
    }
  }
  if (stack.length || !root) throw new ZatcaSigningError('Invalid XML: document is not well-formed.', 'XML_PARSE');
  return { root, source };
}

const elements = node => node.children.filter(child => typeof child !== 'string');
const textOf = node => node.children.map(child => (typeof child === 'string' ? child : textOf(child))).join('');
/* First element at a path of local names below `node` (XPath /a/b/c with first-match semantics). */
function findPath(node, path) {
  let current = node;
  for (const local of path) {
    current = current && elements(current).find(child => child.local === local);
    if (!current) return null;
  }
  return current;
}
const pathText = (node, path) => { const found = findPath(node, path); return found ? textOf(found) : null; };

/* ---------- Invoice hash ---------- */

const escText = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#xD;');
const escAttr = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;').replace(/\t/g, '&#x9;').replace(/\n/g, '&#xA;').replace(/\r/g, '&#xD;');
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function isQrReference(node) {
  if (node.local !== 'AdditionalDocumentReference') return false;
  return elements(node).some(child => {
    if (child.local !== 'ID' || child.uri !== NS.cbc) return false;
    const first = child.children.find(grandchild => typeof grandchild === 'string') || '';
    return first.replace(/[ \t\n\r]+/g, ' ').trim() === 'QR';
  });
}
/* The elements ZATCA leaves out of the hash (the SDK's invoice.xsl): every UBLExtensions and Signature element and
   the AdditionalDocumentReference whose cbc:ID is QR. */
const excludedFromHash = node => node.local === 'UBLExtensions' || node.local === 'Signature' || isQrReference(node);

function writeCanonical(node, parentNs, out) {
  out.push('<', node.name);
  // Namespace declarations that are new at this element, default namespace first, then by prefix.
  for (const prefix of Object.keys(node.ns).sort(byCodePoint)) {
    if (node.ns[prefix] !== (parentNs[prefix] || '')) out.push(prefix ? ` xmlns:${prefix}` : ' xmlns', '="', escAttr(node.ns[prefix]), '"');
  }
  const attrs = node.attrs.map(attr => {
    const colon = attr.name.indexOf(':');
    const prefix = colon < 0 ? '' : attr.name.slice(0, colon);
    const uri = !prefix ? '' : prefix === 'xml' ? 'http://www.w3.org/XML/1998/namespace' : node.ns[prefix];
    if (prefix && !uri) throw new ZatcaSigningError(`Invalid XML: undeclared attribute prefix "${prefix}".`, 'XML_PARSE');
    return { ...attr, uri, local: colon < 0 ? attr.name : attr.name.slice(colon + 1) };
  }).sort((a, b) => byCodePoint(a.uri, b.uri) || byCodePoint(a.local, b.local));
  for (const attr of attrs) out.push(' ', attr.name, '="', escAttr(attr.value), '"');
  out.push('>');
  for (const child of node.children) {
    if (typeof child === 'string') out.push(escText(child));
    else if (!excludedFromHash(child)) writeCanonical(child, node.ns, out);
  }
  out.push('</', node.name, '>');
}

/* The exact byte string ZATCA hashes: the document without its signature parts, in C14N 1.1 form. Works on unsigned
   and signed XML alike, so the hash of a document does not change when it is signed. */
function canonicalInvoice(xml) {
  const { root } = typeof xml === 'string' ? parseXml(xml) : xml;
  if (root.local !== 'Invoice') throw new ZatcaSigningError('Root element must be Invoice.', 'NOT_AN_INVOICE');
  const out = [];
  writeCanonical(root, {}, out);
  return out.join('');
}

/* Base64 SHA-256 invoice hash (KSA-13 / PIH value, QR tag 6, the first ds:Reference digest). Equals the SDK's
   `-generateHash` for the same file. */
function invoiceHash(xml) {
  return crypto.createHash('sha256').update(canonicalInvoice(xml), 'utf8').digest('base64');
}

/* ---------- QR ---------- */

function berLength(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0x81, n]);
  if (n < 0x10000) return Buffer.from([0x82, n >> 8, n & 0xff]);
  throw new ZatcaSigningError('QR field is too long.', 'QR_FIELD_TOO_LONG');
}
function qrField(tag, value, label) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value ?? ''), 'utf8');
  if (!bytes.length) throw new ZatcaSigningError(`${label} is required for the ZATCA QR (tag ${tag}).`, 'QR_FIELD_MISSING');
  return Buffer.concat([Buffer.from([tag]), berLength(bytes.length), bytes]);
}

/* Phase 2 QR payload (base64 TLV). Tags: 1 seller name, 2 seller VAT number, 3 issue timestamp, 4 invoice total with
   VAT, 5 VAT total, 6 invoice hash (base64 text), 7 signature (base64 text), 8 public key (SubjectPublicKeyInfo DER
   bytes), 9 the signature of the signing certificate (DER bytes) — simplified documents only; omit
   certificateSignature for standard documents. Lengths are BER (one byte below 128), as the SDK writes them. */
function phase2Qr({ sellerName, vatNumber, timestamp, total, vatTotal, invoiceHash: hash, signature, publicKey, certificateSignature }) {
  const fields = [
    qrField(1, sellerName, 'Seller name'),
    qrField(2, vatNumber, 'Seller VAT number'),
    qrField(3, timestamp, 'Invoice timestamp'),
    qrField(4, total, 'Invoice total'),
    qrField(5, vatTotal, 'VAT total'),
    qrField(6, hash, 'Invoice hash'),
    qrField(7, signature, 'Signature'),
    qrField(8, Buffer.isBuffer(publicKey) ? publicKey : Buffer.from(publicKey || []), 'Public key'),
  ];
  if (certificateSignature && certificateSignature.length) fields.push(qrField(9, Buffer.from(certificateSignature), 'Certificate signature'));
  return Buffer.concat(fields).toString('base64');
}

/* Inverse of phase2Qr. Tags 1-7 come back as text, 8 and 9 as Buffers. */
function decodePhase2Qr(base64) {
  const bytes = Buffer.from(String(base64 ?? ''), 'base64');
  const names = { 1: 'sellerName', 2: 'vatNumber', 3: 'timestamp', 4: 'total', 5: 'vatTotal', 6: 'invoiceHash', 7: 'signature', 8: 'publicKey', 9: 'certificateSignature' };
  const out = {};
  for (let i = 0; i < bytes.length;) {
    if (i + 2 > bytes.length) throw new ZatcaSigningError('Truncated QR TLV header.', 'QR_DECODE');
    const tag = bytes[i++];
    let length = bytes[i++];
    if (length & 0x80) {
      const count = length & 0x7f;
      if (count === 0 || count > 2 || i + count > bytes.length) throw new ZatcaSigningError('Unsupported QR TLV length.', 'QR_DECODE');
      length = 0;
      for (let k = 0; k < count; k++) length = length * 256 + bytes[i++];
    }
    if (i + length > bytes.length) throw new ZatcaSigningError(`Truncated QR TLV value for tag ${tag}.`, 'QR_DECODE');
    const value = bytes.subarray(i, i + length);
    out[names[tag] || `tag${tag}`] = tag >= 8 ? Buffer.from(value) : value.toString('utf8');
    i += length;
  }
  return out;
}

/* ---------- Signature block ---------- */

const sha256HexBase64 = text => Buffer.from(crypto.createHash('sha256').update(text, 'utf8').digest('hex'), 'utf8').toString('base64');

/* Digest of the certificate as ZATCA defines it: over the certificate's base64 text, hex, then base64. */
function certificateDigest(certificateBase64) {
  return sha256HexBase64(certificateBase64);
}

/* xades:SignedProperties. `standalone` is the form the SDK hashes (the element serialised on its own, so it and each
   ds: child declare their namespace); otherwise the form embedded in the document. Whitespace is significant. */
function signedPropertiesXml({ signingTime, certDigest, issuerName, serialNumber }, standalone) {
  const dsNs = standalone ? ` xmlns:ds="${NS.ds}"` : '';
  const pad = n => ' '.repeat(n);
  return [
    `<xades:SignedProperties${standalone ? ` xmlns:xades="${NS.xades}"` : ''} Id="xadesSignedProperties">`,
    `${pad(36)}<xades:SignedSignatureProperties>`,
    `${pad(40)}<xades:SigningTime>${escText(signingTime)}</xades:SigningTime>`,
    `${pad(40)}<xades:SigningCertificate>`,
    `${pad(44)}<xades:Cert>`,
    `${pad(48)}<xades:CertDigest>`,
    `${pad(52)}<ds:DigestMethod${dsNs} Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>`,
    `${pad(52)}<ds:DigestValue${dsNs}>${escText(certDigest)}</ds:DigestValue>`,
    `${pad(48)}</xades:CertDigest>`,
    `${pad(48)}<xades:IssuerSerial>`,
    `${pad(52)}<ds:X509IssuerName${dsNs}>${escText(issuerName)}</ds:X509IssuerName>`,
    `${pad(52)}<ds:X509SerialNumber${dsNs}>${escText(serialNumber)}</ds:X509SerialNumber>`,
    `${pad(48)}</xades:IssuerSerial>`,
    `${pad(44)}</xades:Cert>`,
    `${pad(40)}</xades:SigningCertificate>`,
    `${pad(36)}</xades:SignedSignatureProperties>`,
    `${pad(32)}</xades:SignedProperties>`,
  ].join('\n');
}

function ublExtensionsXml({ hash, signedPropertiesDigest, signatureValue, certificateBase64, signedProperties }) {
  return `<ext:UBLExtensions>
    <ext:UBLExtension>
        <ext:ExtensionURI>urn:oasis:names:specification:ubl:dsig:enveloped:xades</ext:ExtensionURI>
        <ext:ExtensionContent>
            <sig:UBLDocumentSignatures xmlns:sig="urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2" xmlns:sac="urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2" xmlns:sbc="urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2">
                <sac:SignatureInformation>
                    <cbc:ID>urn:oasis:names:specification:ubl:signature:1</cbc:ID>
                    <sbc:ReferencedSignatureID>urn:oasis:names:specification:ubl:signature:Invoice</sbc:ReferencedSignatureID>
                    <ds:Signature xmlns:ds="${NS.ds}" Id="signature">
                        <ds:SignedInfo>
                            <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2006/12/xml-c14n11"/>
                            <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/>
                            <ds:Reference Id="invoiceSignedData" URI="">
                                <ds:Transforms>
                                    <ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116">
                                        <ds:XPath>not(//ancestor-or-self::ext:UBLExtensions)</ds:XPath>
                                    </ds:Transform>
                                    <ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116">
                                        <ds:XPath>not(//ancestor-or-self::cac:Signature)</ds:XPath>
                                    </ds:Transform>
                                    <ds:Transform Algorithm="http://www.w3.org/TR/1999/REC-xpath-19991116">
                                        <ds:XPath>not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])</ds:XPath>
                                    </ds:Transform>
                                    <ds:Transform Algorithm="http://www.w3.org/2006/12/xml-c14n11"/>
                                </ds:Transforms>
                                <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
                                <ds:DigestValue>${hash}</ds:DigestValue>
                            </ds:Reference>
                            <ds:Reference Type="http://www.w3.org/2000/09/xmldsig#SignatureProperties" URI="#xadesSignedProperties">
                                <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
                                <ds:DigestValue>${signedPropertiesDigest}</ds:DigestValue>
                            </ds:Reference>
                        </ds:SignedInfo>
                        <ds:SignatureValue>${signatureValue}</ds:SignatureValue>
                        <ds:KeyInfo>
                            <ds:X509Data>
                                <ds:X509Certificate>${certificateBase64}</ds:X509Certificate>
                            </ds:X509Data>
                        </ds:KeyInfo>
                        <ds:Object>
                            <xades:QualifyingProperties xmlns:xades="${NS.xades}" Target="signature">
                                ${signedProperties}
                            </xades:QualifyingProperties>
                        </ds:Object>
                    </ds:Signature>
                </sac:SignatureInformation>
            </sig:UBLDocumentSignatures>
        </ext:ExtensionContent>
    </ext:UBLExtension>
</ext:UBLExtensions>`;
}

const qrReferenceXml = qr => `<cac:AdditionalDocumentReference>
        <cbc:ID>QR</cbc:ID>
        <cac:Attachment>
            <cbc:EmbeddedDocumentBinaryObject mimeCode="text/plain">${qr}</cbc:EmbeddedDocumentBinaryObject>
        </cac:Attachment>
</cac:AdditionalDocumentReference>`;

const SIGNATURE_REFERENCE_XML = `<cac:Signature>
      <cbc:ID>urn:oasis:names:specification:ubl:signature:Invoice</cbc:ID>
      <cbc:SignatureMethod>urn:oasis:names:specification:ubl:dsig:enveloped:xades</cbc:SignatureMethod>
</cac:Signature>`;

/* SigningTime is written without a zone, as the SDK does (it uses the local clock). A Date is rendered as Saudi time
   (UTC+3, no DST) to agree with cbc:IssueTime; a string is used as given. */
function formatSigningTime(value) {
  if (typeof value === 'string') {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z?$/.test(value)) throw new ZatcaSigningError('signingTime must be YYYY-MM-DDTHH:mm:ss.', 'INVALID_SIGNING_TIME');
    return value;
  }
  const date = value == null ? new Date() : new Date(value);
  if (Number.isNaN(date.getTime())) throw new ZatcaSigningError('signingTime is not a valid date.', 'INVALID_SIGNING_TIME');
  return new Date(date.getTime() + 3 * 3600 * 1000).toISOString().slice(0, 19);
}

/* What the QR and the checks read from the invoice body. */
function invoiceFields(root) {
  const required = (value, label) => {
    const text = String(value ?? '').trim();
    if (!text) throw new ZatcaSigningError(`${label} is missing from the invoice XML.`, 'INVOICE_FIELD_MISSING');
    return text;
  };
  const typeCode = findPath(root, ['InvoiceTypeCode']);
  const typeName = required(typeCode && (typeCode.attrs.find(attr => attr.name === 'name') || {}).value, 'InvoiceTypeCode name');
  const issueDate = required(pathText(root, ['IssueDate']), 'IssueDate');
  const issueTime = required(pathText(root, ['IssueTime']), 'IssueTime');
  if (!/^\d{2}:\d{2}:\d{2}/.test(issueTime)) throw new ZatcaSigningError('IssueTime must be HH:mm:ss.', 'INVOICE_FIELD_MISSING');
  return {
    simplified: typeName.startsWith('02'),
    sellerName: required(pathText(root, ['AccountingSupplierParty', 'Party', 'PartyLegalEntity', 'RegistrationName']), 'Seller name'),
    vatNumber: required(pathText(root, ['AccountingSupplierParty', 'Party', 'PartyTaxScheme', 'CompanyID']), 'Seller VAT number'),
    timestamp: `${issueDate}T${issueTime.slice(0, 8)}`,
    // Tag 4 follows the amount due for payment (BT-115), which is what SDK 3.4.9 writes and checks.
    total: required(pathText(root, ['LegalMonetaryTotal', 'PayableAmount']) ?? pathText(root, ['LegalMonetaryTotal', 'TaxInclusiveAmount']), 'Invoice total'),
    vatTotal: required(pathText(root, ['TaxTotal', 'TaxAmount']), 'VAT total'),
  };
}

/* Signs an unsigned UBL invoice / credit note / debit note (standard or simplified).

   xml             unsigned XML, e.g. buildZatcaInvoice(...).xml; its root must declare the cac, cbc and ext prefixes
   privateKeyPem   secp256k1 private key (PKCS#8 or SEC1 PEM) belonging to the certificate
   certificatePem  the CSID certificate (PEM, or the bare base64 certificate)
   signingTime     Date or 'YYYY-MM-DDTHH:mm:ss'; defaults to now

   Returns { xml, invoiceHash, signatureValue, qr, signingTime, certificateDigest, signedPropertiesDigest, simplified }.
   `xml` is the signed document: ext:UBLExtensions (XAdES) first, then the QR reference and cac:Signature placed before
   cac:AccountingSupplierParty. `invoiceHash` is the value the next document carries as its PIH. */
function signInvoice({ xml, privateKeyPem, certificatePem, signingTime }) {
  const parsed = parseXml(xml);
  const { root, source } = parsed;
  if (root.local !== 'Invoice') throw new ZatcaSigningError('Root element must be Invoice.', 'NOT_AN_INVOICE');
  for (const prefix of ['cac', 'cbc', 'ext']) {
    if (root.ns[prefix] !== NS[prefix]) throw new ZatcaSigningError(`The Invoice element must declare xmlns:${prefix}.`, 'NAMESPACE_MISSING');
  }
  const alreadySigned = node => excludedFromHash(node) || elements(node).some(alreadySigned);
  if (elements(root).some(alreadySigned)) throw new ZatcaSigningError('The document already carries a signature, QR or UBLExtensions.', 'ALREADY_SIGNED');
  const supplier = elements(root).find(child => child.local === 'AccountingSupplierParty');
  if (!supplier) throw new ZatcaSigningError('AccountingSupplierParty is missing from the invoice XML.', 'INVOICE_FIELD_MISSING');

  const privateKey = loadPrivateKey(privateKeyPem);
  const certificate = parseCertificate(certificatePem);
  const keyPublic = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  if (!keyPublic.equals(certificate.publicKey.export({ format: 'der', type: 'spki' }))) {
    throw new ZatcaSigningError('The private key does not belong to the certificate.', 'KEY_CERTIFICATE_MISMATCH');
  }

  const fields = invoiceFields(root);
  const hash = crypto.createHash('sha256').update(canonicalInvoice(parsed), 'utf8').digest('base64');
  const signatureValue = crypto.sign('sha256', Buffer.from(hash, 'base64'), privateKey).toString('base64');
  const time = formatSigningTime(signingTime);
  const properties = { signingTime: time, certDigest: certificateDigest(certificate.base64), issuerName: certificate.issuerName, serialNumber: certificate.serialNumber };
  const signedPropertiesDigest = sha256HexBase64(signedPropertiesXml(properties, true));
  const qr = phase2Qr({
    sellerName: fields.sellerName, vatNumber: fields.vatNumber, timestamp: fields.timestamp, total: fields.total, vatTotal: fields.vatTotal,
    invoiceHash: hash, signature: signatureValue, publicKey: certificate.publicKeyDer,
    certificateSignature: fields.simplified ? certificate.signature : null,
  });

  const extensions = ublExtensionsXml({ hash, signedPropertiesDigest, signatureValue, certificateBase64: certificate.base64, signedProperties: signedPropertiesXml(properties, false) });
  const signed = `<?xml version="1.0" encoding="UTF-8"?>\n${source.slice(root.start, root.openEnd)}${extensions}${source.slice(root.openEnd, supplier.start)}${qrReferenceXml(qr)}${SIGNATURE_REFERENCE_XML}${source.slice(supplier.start, root.end)}`;
  // The signature parts must be invisible to the hash; refuse to return a document where they are not.
  if (invoiceHash(signed) !== hash) throw new ZatcaSigningError('Signed document does not hash to the signed value.', 'HASH_MISMATCH');
  return { xml: signed, invoiceHash: hash, signatureValue, qr, signingTime: time, certificateDigest: properties.certDigest, signedPropertiesDigest, simplified: fields.simplified };
}

/* ---------- Local verification (the SDK's signature and QR checks, re-done here) ---------- */

const SIGNATURE_PATH = ['UBLExtensions', 'UBLExtension', 'ExtensionContent', 'UBLDocumentSignatures', 'SignatureInformation', 'Signature'];

/* Re-checks a signed document: hash, signature value, certificate and signed-properties digests, issuer and serial,
   and every QR tag. Returns { valid, errors: [{ code, message }], invoiceHash, qr }. It proves internal consistency
   with the certificate inside the document (or `certificatePem` when given); it is not ZATCA clearance. */
function verifySignedInvoice({ xml, certificatePem }) {
  const errors = [];
  const add = (code, message) => errors.push({ code, message });
  const parsed = parseXml(xml);
  const { root, source } = parsed;
  const hash = crypto.createHash('sha256').update(canonicalInvoice(parsed), 'utf8').digest('base64');
  const signature = findPath(root, SIGNATURE_PATH);
  if (!signature) return { valid: false, errors: [{ code: 'signature', message: 'The document has no ds:Signature.' }], invoiceHash: hash, qr: null };
  const text = path => (pathText(signature, path) || '').trim();
  const references = elements(findPath(signature, ['SignedInfo']) || { children: [] }).filter(child => child.local === 'Reference');
  const digestOf = reference => (reference ? (pathText(reference, ['DigestValue']) || '').trim() : '');

  let certificate = null;
  try { certificate = parseCertificate(text(['KeyInfo', 'X509Data', 'X509Certificate'])); } catch { add('certificate', 'The embedded certificate cannot be read.'); }
  if (certificate && certificatePem) {
    let expected = null;
    try { expected = parseCertificate(certificatePem); } catch { add('certificate', 'The expected certificate cannot be read.'); }
    if (expected && !expected.der.equals(certificate.der)) add('certificate', 'The embedded certificate is not the expected certificate.');
  }
  if (digestOf(references[0]) !== hash) add('invoiceSignedDataDigestValue', 'The signed invoice digest is not the invoice hash.');
  const signatureValue = text(['SignatureValue']);
  if (certificate) {
    let ok = false;
    try { ok = crypto.verify('sha256', Buffer.from(hash, 'base64'), certificate.publicKey, Buffer.from(signatureValue, 'base64')); } catch { ok = false; }
    if (!ok) add('signatureValue', 'The signature value does not verify with the certificate public key.');
  }
  const properties = findPath(signature, ['Object', 'QualifyingProperties', 'SignedProperties']);
  if (!properties) add('xadesSignedPropertiesDigestValue', 'xades:SignedProperties is missing.');
  else {
    // The element as it stands in the document, with the namespace declarations a standalone serialisation adds.
    const standalone = source.slice(properties.start, properties.end)
      .replace(/^<xades:SignedProperties(?![^>]*xmlns:xades=)/, `<xades:SignedProperties xmlns:xades="${NS.xades}"`)
      .replace(/<(ds:[A-Za-z0-9]+)(?![^>]*xmlns:ds=)/g, `<$1 xmlns:ds="${NS.ds}"`);
    if (digestOf(references[1]) !== sha256HexBase64(standalone)) add('xadesSignedPropertiesDigestValue', 'The signed-properties digest does not match.');
    if (certificate) {
      const cert = ['SignedSignatureProperties', 'SigningCertificate', 'Cert'];
      if ((pathText(properties, [...cert, 'CertDigest', 'DigestValue']) || '').trim() !== certificateDigest(certificate.base64)) add('signingCertificateDigestValue', 'The certificate digest does not match.');
      if ((pathText(properties, [...cert, 'IssuerSerial', 'X509IssuerName']) || '').trim() !== certificate.issuerName) add('X509IssuerName', 'The issuer name does not match the certificate.');
      if ((pathText(properties, [...cert, 'IssuerSerial', 'X509SerialNumber']) || '').trim() !== certificate.serialNumber) add('X509SerialNumber', 'The serial number does not match the certificate.');
    }
  }

  let qr = null;
  const qrReference = elements(root).find(isQrReference);
  const qrText = qrReference ? (pathText(qrReference, ['Attachment', 'EmbeddedDocumentBinaryObject']) || '').trim() : '';
  if (!qrText) add('QRCODE_INVALID', 'The document has no QR.');
  else {
    try { qr = decodePhase2Qr(qrText); } catch { add('QRCODE_INVALID', 'The QR is not valid TLV.'); }
  }
  if (qr) {
    let fields = null;
    try { fields = invoiceFields(root); } catch (error) { add('QRCODE_INVALID', error.message); }
    if (fields) {
      for (const [key, label] of [['sellerName', 'seller name'], ['vatNumber', 'VAT number'], ['timestamp', 'timestamp'], ['total', 'invoice total'], ['vatTotal', 'VAT total']]) {
        if (qr[key] !== fields[key]) add(key, `QR ${label} does not match the invoice.`);
      }
      if (qr.invoiceHash !== hash) add('hashedXml', 'QR invoice hash does not match the invoice.');
      if (qr.signature !== signatureValue) add('digital signature', 'QR signature does not match the signature value.');
      if (certificate && !(qr.publicKey && qr.publicKey.equals(certificate.publicKeyDer))) add('publicKey', 'QR public key does not match the certificate.');
      if (certificate && fields.simplified && !(qr.certificateSignature && qr.certificateSignature.equals(certificate.signature))) add('certificate signature', 'QR tag 9 is not the certificate signature.');
    }
  }
  return { valid: errors.length === 0, errors, invoiceHash: hash, qr };
}

// Never substitute the locally generated standard QR for the authority's stamp.
async function customerQr(store, ref) {
  const state = await store.documentStatus(ref);
  const row = state.submission;
  if (!state.eligible || state.environment !== 'production' || row?.environment !== 'production' ||
      !['accepted', 'accepted_with_warnings'].includes(row.status) ||
      row.invoice_id !== ref.invoiceId || (row.note_id || null) !== (ref.noteId || null) ||
      row.document_type !== state.document?.kind || !['clearance', 'reporting'].includes(row.mode)) return null;
  const standard = row.mode === 'clearance';
  const { xml } = await store.xmlOf(row.id, standard ? 'cleared' : 'signed');
  if (invoiceHash(xml) !== row.invoice_hash) return null;
  const root = parseXml(xml).root;
  const refs = elements(root).filter(isQrReference);
  if (refs.length !== 1 || pathText(root, ['UUID']) !== row.document_uuid) return null;
  const payload = (pathText(refs[0], ['Attachment', 'EmbeddedDocumentBinaryObject']) || '').trim();
  const qr = decodePhase2Qr(payload);
  if (qr.invoiceHash !== row.invoice_hash || !qr.signature || !qr.publicKey?.length ||
      invoiceFields(root).simplified !== !standard || (!standard && (!qr.certificateSignature?.length || payload !== row.qr))) return null;
  return payload;
}

module.exports = {
  customerQr,
  ZatcaSigningError,
  parseXml, canonicalInvoice, invoiceHash,
  phase2Qr, decodePhase2Qr,
  certificateDigest, signInvoice, verifySignedInvoice,
};

'use strict';

/* Development-time proof that the XML this app builds, hashes and signs in JavaScript is accepted by ZATCA's official
   Java SDK (the "Fatoora" command-line tool). It is NOT part of the app: Vercel runs Node only, so production signs
   and hashes with lib/zatcaSigner.js, and this script is how that code is checked against the SDK on a developer's PC.

   What it does, for six document types (standard and simplified × invoice, credit note, debit note):
     1. builds the document with lib/zatcaPhase2.js (synthetic seller, buyer and lines), chained by previous hash;
     2. hashes and signs it with lib/zatcaSigner.js and a throwaway certificate generated for this run only;
     3. asks the SDK for the hash (-generateHash) and compares it with ours;
     4. asks the SDK to validate the app-signed file (-validate) and records every stage the SDK printed;
     5. asks the SDK to sign the same unsigned file (-sign), validates that too, and checks our own verifier agrees;
     6. two negative controls: a document altered after signing and a wrong previous-hash file must NOT pass.

   Nothing here contacts ZATCA or any other host: the SDK commands used are offline, and the Java process is started
   with every proxy pointed at a closed loopback port, so an attempt to open a connection would fail the run.
   No real certificate, key, VAT number or customer is used; the throwaway key is deleted when the run ends.

   Usage (from apps/accounting):
     node scripts/verify-zatca-sdk.js --sdk "<folder of zatca-einvoicing-sdk-Java-238-R3.4.9>" --java "<java.exe or JAVA_HOME folder>"
   or with environment variables:
     ZATCA_SDK_HOME=<sdk folder>  ZATCA_JAVA=<java.exe or a Java home folder>  node scripts/verify-zatca-sdk.js
   Options:
     --out <folder>   where the work files go (default: a new folder under the system temp directory)
     --json <file>    also write the results as JSON
     --keep           keep the work files (the throwaway private key is deleted regardless)
   The SDK folder is only read. Its own Configuration/config.json is not used and not changed: this script writes a
   configuration of its own into the work folder and hands it to the SDK through SDK_CONFIG for this process only.
   Exit code: 0 every check passed · 1 a check failed · 2 the SDK or Java could not be used (nothing was run). */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const { buildZatcaInvoice, validateZatcaInvoice, INITIAL_PIH } = require('../lib/zatcaPhase2');
const { invoiceHash, signInvoice, verifySignedInvoice } = require('../lib/zatcaSigner');
const { generateKeyPair, buildSelfSignedTestCertificate } = require('../lib/zatcaCrypto');

const STAGES = ['XSD', 'EN', 'KSA', 'QR', 'SIGNATURE', 'PIH'];
const STAGE_NAMES = { XSD: 'UBL 2.1 schema (XSD)', EN: 'EN 16931 rules', KSA: 'KSA (ZATCA) rules', QR: 'QR code', SIGNATURE: 'Cryptographic stamp', PIH: 'Previous invoice hash' };
const SUPPORTED_JAVA = { min: 11, maxExclusive: 15 }; // the SDK readme: Java ">=11 and <15"

function usageError(message) {
  console.error(`verify-zatca-sdk: ${message}`);
  console.error('Give the SDK folder with --sdk or ZATCA_SDK_HOME, and Java with --java, ZATCA_JAVA or JAVA_HOME. See the header of this file.');
  process.exit(2);
}

function parseArgs(argv) {
  const out = { keep: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keep') out.keep = true;
    else if (['--sdk', '--java', '--out', '--json'].includes(a)) { if (argv[i + 1] === undefined) usageError(`${a} needs a value.`); out[a.slice(2)] = argv[++i]; }
    else usageError(`unknown argument ${a}`);
  }
  return out;
}

const sha256File = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/* The SDK as it is on disk: version, the files a run uses and their SHA-256. Throws a usage error when incomplete. */
function inspectSdk(home) {
  if (!home) usageError('the SDK folder was not given.');
  const root = path.resolve(home);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) usageError(`the SDK folder does not exist: ${root}`);
  const at = rel => path.join(root, rel);
  let version = null;
  try { version = JSON.parse(fs.readFileSync(at('Apps/global.json'), 'utf8')).version; } catch { usageError(`Apps/global.json was not found or could not be read under ${root}`); }
  if (!/^[A-Za-z0-9._-]+$/.test(String(version || ''))) usageError('Apps/global.json names no usable version.');
  const files = {
    jar: at(`Apps/zatca-einvoicing-sdk-${version}.jar`),
    xsd: at('Data/Schemas/xsds/UBL2.1/xsd/maindoc/UBL-Invoice-2.1.xsd'),
    enSchematron: at('Data/Rules/schematrons/CEN-EN16931-UBL.xsl'),
    zatcaSchematron: at('Data/Rules/schematrons/20210819_ZATCA_E-invoice_Validation_Rules.xsl'),
    usage: at('Configuration/usage.txt'),
  };
  for (const [name, file] of Object.entries(files)) if (!fs.existsSync(file)) usageError(`the SDK is incomplete: ${name} is missing (${file})`);
  const inputDir = at('Data/Input');
  if (!fs.existsSync(inputDir)) usageError(`the SDK is incomplete: Data/Input is missing (${inputDir})`);
  return { root, version, files, inputDir, appsDir: at('Apps'), hashes: Object.fromEntries(Object.entries(files).map(([k, f]) => [k, sha256File(f)])) };
}

/* Java as given. A folder is taken as a Java home (bin/java inside it). No search of PATH: a missing value is an error. */
function inspectJava(given, source) {
  if (!given) usageError('Java was not given.');
  let exe = path.resolve(given);
  if (fs.existsSync(exe) && fs.statSync(exe).isDirectory()) {
    const inHome = ['bin/java.exe', 'bin/java'].map(p => path.join(exe, p)).find(p => fs.existsSync(p));
    if (!inHome) usageError(`no bin/java under the Java folder from ${source}: ${exe}`);
    exe = inHome;
  }
  if (!fs.existsSync(exe)) usageError(`the Java executable from ${source} does not exist: ${exe}`);
  const probe = spawnSync(exe, ['-version'], { encoding: 'utf8' });
  const text = `${probe.stderr || ''}${probe.stdout || ''}`;
  const match = text.match(/version "([^"]+)"/);
  if (probe.status !== 0 || !match) usageError(`could not run ${exe} -version`);
  const parts = match[1].split('.');
  const major = Number(parts[0] === '1' ? parts[1] : parts[0]);
  if (!(major >= SUPPORTED_JAVA.min && major < SUPPORTED_JAVA.maxExclusive)) {
    usageError(`Java ${match[1]} was given, but this SDK needs Java ${SUPPORTED_JAVA.min} to ${SUPPORTED_JAVA.maxExclusive - 1} (its readme: ">=11 and <15"). Nothing was run.`);
  }
  return { exe, version: match[1], major, description: text.split(/\r?\n/).filter(Boolean).slice(0, 2).join(' | '), source };
}

/* ---------- synthetic documents ---------- */

const SELLER = { name: 'SYNTHETIC TEST SELLER CO', vatNumber: '399999999900003', crNumber: '1010010000',
  address: { street: 'SYNTHETIC TEST STREET', buildingNumber: '1234', district: 'SYNTHETIC DISTRICT', city: 'Riyadh', postalCode: '12345' } };
const BUYER_ADDRESS = { street: 'SYNTHETIC BUYER ROAD', buildingNumber: '4321', district: 'SYNTHETIC BUYER DISTRICT', city: 'Jeddah', postalCode: '21451', countryCode: 'SA' };
const DOCUMENT_TYPES = [
  ['standard', 'invoice', 'Standard tax invoice'], ['simplified', 'invoice', 'Simplified tax invoice'],
  ['standard', 'credit_note', 'Standard credit note'], ['standard', 'debit_note', 'Standard debit note'],
  ['simplified', 'credit_note', 'Simplified credit note'], ['simplified', 'debit_note', 'Simplified debit note'],
];

function line(description, qty, price, discount) {
  const gross = Math.round(qty * price * 100); const d = Math.round(discount * 100); const net = gross - d; const tax = Math.round(net * 0.15);
  const f = c => (c / 100).toFixed(2);
  return { row: { description, qty: String(qty), unit_price: price.toFixed(2), tax_rate: '15', line_gross: f(gross), line_discount: f(d), line_net: f(net), line_tax: f(tax) }, net, tax };
}

function buildDocuments(now) {
  const f = c => (c / 100).toFixed(2);
  const invoiceLines = [line('SYNTHETIC aluminium profile 6m "A&B" <test>', 3, 125.5, 0), line('SYNTHETIC installation service', 1, 400, 40)];
  const creditLines = [line('SYNTHETIC aluminium profile 6m "A&B" <test>', 1, 125.5, 0)];
  const debitLines = [line('SYNTHETIC delivery', 1, 50, 0)];
  const base = now.getTime() - 3600 * 1000; // issued an hour ago, one second apart
  const originals = {};
  let pih = INITIAL_PIH;
  return DOCUMENT_TYPES.map(([variant, kind, title], i) => {
    const lines = kind === 'invoice' ? invoiceLines : kind === 'credit_note' ? creditLines : debitLines;
    const net = lines.reduce((s, l) => s + l.net, 0); const tax = lines.reduce((s, l) => s + l.tax, 0);
    const postedAt = new Date(base + i * 1000);
    const date = new Date(postedAt.getTime() + 3 * 3600 * 1000).toISOString().slice(0, 10); // Saudi date of issue
    const prefix = kind === 'invoice' ? 'INV' : kind === 'credit_note' ? 'CN' : 'DN';
    const number = `${prefix}-SYN-${String(i + 1).padStart(5, '0')}`;
    if (kind === 'invoice') originals[variant] = { number, date };
    const input = {
      kind, number, uuid: crypto.randomUUID(), invoiceDate: date, postedAt: postedAt.toISOString(),
      customerName: variant === 'standard' ? 'SYNTHETIC BUYER TRADING CO' : 'SYNTHETIC WALK-IN CUSTOMER',
      customerVat: variant === 'standard' ? '311111111111113' : null, customerAddress: variant === 'standard' ? BUYER_ADDRESS : null,
      lines: lines.map(l => l.row), subtotal: f(net), tax_amount: f(tax), total_amount: f(net + tax),
      original: kind === 'invoice' ? null : originals[variant], reason: kind === 'invoice' ? null : 'SYNTHETIC: adjustment for the SDK check',
    };
    const built = buildZatcaInvoice(input, SELLER, { icv: i + 1, pih });
    const doc = { name: `${variant}-${kind}`, title, variant, kind, number, xml: built.xml, pih, icv: i + 1, local: validateZatcaInvoice(built) };
    pih = invoiceHash(built.xml);
    return doc;
  });
}

/* ---------- the SDK ---------- */

function parseSdkOutput(out) {
  const result = (out.match(/GLOBAL VALIDATION RESULT = (\w+)/) || [])[1] || null;
  const stages = {};
  for (const m of out.matchAll(/\[(\w+)\] validation result : (\w+)/g)) stages[m[1]] = m[2];
  const errors = []; const warnings = [];
  for (const row of out.split(/\r?\n/)) {
    const m = row.match(/\[(ERROR|WARN)\][^-]*- CODE : ([^,]+), MESSAGE : (.*)$/);
    if (m) (m[1] === 'WARN' ? warnings : errors).push({ code: m[2].trim(), message: m[3].trim().slice(0, 240) });
  }
  return { result, stages, errors, warnings };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const sdk = inspectSdk(args.sdk || process.env.ZATCA_SDK_HOME);
  const javaSource = args.java ? '--java' : process.env.ZATCA_JAVA ? 'ZATCA_JAVA' : process.env.JAVA_HOME ? 'JAVA_HOME' : null;
  const java = inspectJava(args.java || process.env.ZATCA_JAVA || process.env.JAVA_HOME, javaSource);
  const work = path.resolve(args.out || fs.mkdtempSync(path.join(os.tmpdir(), 'af-zatca-sdk-verify-')));
  fs.mkdirSync(work, { recursive: true });

  // Throwaway certificate for this run only. It is self-signed and synthetic: ZATCA never issued it.
  const now = new Date();
  const pair = generateKeyPair();
  const certificatePem = buildSelfSignedTestCertificate({
    privateKeyPem: pair.privateKeyPem, commonName: 'SDK-CHECK-399999999900003', organizationName: 'SYNTHETIC TEST ONLY',
    serialNumber: BigInt(`0x${crypto.randomBytes(8).toString('hex')}`) | 1n,
    notBefore: new Date(now.getTime() - 24 * 3600 * 1000).toISOString(), notAfter: new Date(now.getTime() + 30 * 24 * 3600 * 1000).toISOString(),
  });
  const certFile = path.join(work, 'test-certificate.pem'); const keyFile = path.join(work, 'test-key.pem'); const configFile = path.join(work, 'sdk-config.json');
  // The SDK reads both files as bare base64 (no PEM header lines); the key as SEC1 DER.
  fs.writeFileSync(certFile, certificatePem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''));
  fs.writeFileSync(keyFile, crypto.createPrivateKey(pair.privateKeyPem).export({ format: 'der', type: 'sec1' }).toString('base64'));

  const configFor = pihFile => fs.writeFileSync(configFile, JSON.stringify({
    xsdPath: sdk.files.xsd, enSchematron: sdk.files.enSchematron, zatcaSchematron: sdk.files.zatcaSchematron,
    certPath: certFile, privateKeyPath: keyFile, pihPath: pihFile, inputPath: sdk.inputDir, usagePathFile: sdk.files.usage,
  }));
  const offline = ['http', 'https'].flatMap(p => [`-D${p}.proxyHost=127.0.0.1`, `-D${p}.proxyPort=9`]).concat(['-DsocksProxyHost=127.0.0.1', '-DsocksProxyPort=9']);
  function run(pihFile, sdkArgs) {
    configFor(pihFile);
    const r = spawnSync(java.exe, ['-Djdk.module.illegalAccess=deny', '-Dfile.encoding=UTF-8', ...offline, '-jar', sdk.files.jar, '--globalVersion', sdk.version, ...sdkArgs],
      { env: { ...process.env, SDK_CONFIG: configFile, FATOORA_HOME: sdk.appsDir }, encoding: 'utf8', cwd: work, maxBuffer: 64 * 1024 * 1024 });
    if (r.error) throw r.error;
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  }
  const sdkHash = (pihFile, file) => (run(pihFile, ['-generateHash', '-invoice', file]).out.match(/INVOICE HASH = (\S+)/) || [])[1] || null;
  const validate = (pihFile, file) => { const r = run(pihFile, ['-validate', '-invoice', file]); return { exit: r.code, ...parseSdkOutput(r.out) }; };

  console.log(`ZATCA SDK ${sdk.version}  (${sdk.root})`);
  console.log(`  jar SHA-256            ${sdk.hashes.jar}`);
  console.log(`  KSA rules SHA-256      ${sdk.hashes.zatcaSchematron}`);
  console.log(`  EN 16931 rules SHA-256 ${sdk.hashes.enSchematron}`);
  console.log(`  UBL invoice XSD SHA-256 ${sdk.hashes.xsd}`);
  console.log(`Java ${java.version}  (${java.exe}, from ${java.source})`);
  console.log(`Work folder ${work}\n`);

  let failed = 0;
  const check = (ok, what) => { if (!ok) { failed += 1; console.log(`    !! FAILED: ${what}`); } return !!ok; };
  const codes = list => list.map(e => e.code).join(', ') || 'none';
  const report = { at: now.toISOString(), sdk: { version: sdk.version, hashes: sdk.hashes }, java: { version: java.version, source: java.source }, documents: [], negative: [] };

  let good = null;
  try {
    const documents = buildDocuments(now);
    let previousSdkHash = null;
    for (const d of documents) {
      const unsignedFile = path.join(work, `${d.name}.xml`); const pihFile = path.join(work, `${d.name}.pih.txt`);
      const appSignedFile = path.join(work, `${d.name}.app-signed.xml`); const sdkSignedFile = path.join(work, `${d.name}.sdk-signed.xml`);
      fs.writeFileSync(unsignedFile, d.xml); fs.writeFileSync(pihFile, d.pih);

      const ours = invoiceHash(d.xml);
      const theirs = sdkHash(pihFile, unsignedFile);
      const signed = signInvoice({ xml: d.xml, privateKeyPem: pair.privateKeyPem, certificatePem, signingTime: now });
      fs.writeFileSync(appSignedFile, signed.xml);
      const signedHash = sdkHash(pihFile, appSignedFile);
      const app = validate(pihFile, appSignedFile);
      const local = verifySignedInvoice({ xml: signed.xml, certificatePem });

      const s = run(pihFile, ['-sign', '-invoice', unsignedFile, '-signedInvoice', sdkSignedFile]);
      const sdkSignedOk = s.code === 0 && fs.existsSync(sdkSignedFile);
      const sdkSigned = sdkSignedOk ? validate(pihFile, sdkSignedFile) : { exit: s.code, result: null, stages: {}, errors: [{ code: 'sign', message: 'the SDK did not write a signed file' }], warnings: [] };
      const sdkSignedLocal = sdkSignedOk ? verifySignedInvoice({ xml: fs.readFileSync(sdkSignedFile, 'utf8'), certificatePem }) : { valid: false, errors: [] };

      const row = {
        document: d.name, title: d.title, number: d.number, icv: d.icv, local_rules: d.local.valid,
        hash: { ours, sdk: theirs, equal: ours === theirs, sdk_hash_of_signed_equal: signedHash === ours, pih_is_previous_sdk_hash: d.icv === 1 ? d.pih === INITIAL_PIH : d.pih === previousSdkHash },
        app_signed: { sdk_exit: app.exit, result: app.result, stages: app.stages, errors: app.errors, warnings: app.warnings, local_verify: local.valid },
        sdk_signed: { sdk_exit: sdkSigned.exit, result: sdkSigned.result, stages: sdkSigned.stages, errors: sdkSigned.errors, warnings: sdkSigned.warnings, accepted_by_our_verifier: sdkSignedLocal.valid },
        stages_run: STAGES.filter(st => app.stages[st] !== undefined), stages_not_run: STAGES.filter(st => app.stages[st] === undefined),
      };
      report.documents.push(row);
      previousSdkHash = theirs;
      if (d.name === 'simplified-invoice') good = { d, signed, pihFile };

      console.log(`=== ${d.title} (${d.number}, ICV ${d.icv})`);
      console.log(`    hash: ours equals the SDK's: ${row.hash.equal}; signed file hashes the same: ${row.hash.sdk_hash_of_signed_equal}; PIH is the previous document's SDK hash: ${row.hash.pih_is_previous_sdk_hash}`);
      console.log(`    signed by the app -> SDK -validate: ${app.result} (exit ${app.exit}); stages ${STAGES.map(st => `${st}=${app.stages[st] || 'not run'}`).join(' ')}; errors ${codes(app.errors)}; warnings ${codes(app.warnings)}`);
      console.log(`    signed by the SDK -> SDK -validate: ${sdkSigned.result} (exit ${sdkSigned.exit}); stages ${STAGES.map(st => `${st}=${sdkSigned.stages[st] || 'not run'}`).join(' ')}; our verifier accepts it: ${sdkSignedLocal.valid}`);
      for (const e of [...app.errors, ...app.warnings, ...sdkSigned.errors, ...sdkSigned.warnings]) console.log(`      ${e.code}: ${e.message}`);
      check(d.local.valid, `${d.name}: the app's own rules`);
      check(row.hash.equal && row.hash.sdk_hash_of_signed_equal && row.hash.pih_is_previous_sdk_hash, `${d.name}: hash and chain`);
      check(app.result === 'PASSED' && app.exit === 0 && !app.errors.length && Object.values(app.stages).every(v => v === 'PASSED') && row.stages_run.length >= 4, `${d.name}: SDK validation of the app-signed file`);
      check(['XSD', 'EN', 'KSA', 'PIH'].every(st => app.stages[st] === 'PASSED'), `${d.name}: XSD, EN, KSA and PIH stages must run`);
      if (d.variant === 'simplified') check(app.stages.QR === 'PASSED' && app.stages.SIGNATURE === 'PASSED', `${d.name}: QR and SIGNATURE stages must run for a simplified document`);
      check(local.valid, `${d.name}: the app's own signature check`);
      check(sdkSigned.result === 'PASSED' && sdkSigned.exit === 0 && sdkSignedLocal.valid, `${d.name}: the SDK-signed file`);
    }

    // Negative controls: the SDK must refuse these, otherwise a PASSED above would prove nothing.
    if (good) {
      console.log('\n=== negative controls (simplified tax invoice, signed by the app)');
      const tampered = path.join(work, 'negative-amount.xml');
      fs.writeFileSync(tampered, good.signed.xml.replace('<cbc:PayableAmount currencyID="SAR">', '<cbc:PayableAmount currencyID="SAR">1'));
      const a = validate(good.pihFile, tampered);
      const wrongPih = path.join(work, 'negative.pih.txt'); fs.writeFileSync(wrongPih, crypto.createHash('sha256').update('not the previous document').digest('base64'));
      const goodFile = path.join(work, `${good.d.name}.app-signed.xml`);
      const b = validate(wrongPih, goodFile);
      report.negative.push({ case: 'amount changed after signing', result: a.result, stages: a.stages, errors: a.errors.map(e => e.code) });
      report.negative.push({ case: 'wrong previous-hash file', result: b.result, stages: b.stages, errors: b.errors.map(e => e.code) });
      console.log(`    amount changed after signing: ${a.result}; errors ${codes(a.errors)}`);
      console.log(`    wrong previous-hash file:     ${b.result}; PIH stage ${b.stages.PIH || 'not run'}; errors ${codes(b.errors)}`);
      check(a.result !== 'PASSED', 'a document altered after signing must not pass');
      check(b.result !== 'PASSED' && b.stages.PIH !== 'PASSED', 'a wrong previous hash must not pass');
    } else check(false, 'no simplified invoice was built for the negative controls');
  } finally {
    fs.rmSync(keyFile, { force: true }); // the throwaway key never stays on disk
    if (!args.keep) fs.rmSync(work, { recursive: true, force: true });
  }

  // Summary table: document type by SDK stage.
  const cell = v => (v === undefined ? 'not run' : v === 'PASSED' ? 'pass' : String(v).toLowerCase());
  console.log('\nDocument type                 | ' + STAGES.map(s => s.padEnd(9)).join(' | ') + ' | SDK result');
  console.log('-'.repeat(30) + '|' + STAGES.map(() => '-'.repeat(11)).join('|') + '|-----------');
  for (const r of report.documents) console.log(`${r.title.padEnd(29)} | ${STAGES.map(s => cell(r.app_signed.stages[s]).padEnd(9)).join(' | ')} | ${r.app_signed.result}`);
  console.log(`\nStages: ${STAGES.map(s => `${s} = ${STAGE_NAMES[s]}`).join('; ')}.`);
  console.log('"not run" is what the SDK itself does: it prints no QR or SIGNATURE stage for standard documents (ZATCA stamps those at clearance).');

  report.passed = failed === 0;
  if (args.json) fs.writeFileSync(path.resolve(args.json), JSON.stringify(report, null, 2));
  console.log(`\n${failed ? `${failed} CHECK(S) FAILED` : `ALL CHECKS PASSED: ${report.documents.length} document types`}${args.keep ? `  (work files: ${work})` : ''}`);
  process.exit(failed ? 1 : 0);
}

main();

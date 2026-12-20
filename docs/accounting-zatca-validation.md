# Accounting: ZATCA validation, document lifecycle and onboarding preparation (2026-12-11)

Status in one paragraph: the Accounting app builds, hashes and signs ZATCA Phase 2 documents in JavaScript, and that
output is accepted by ZATCA's official SDK for all six document types. The lifecycle around a document (status,
ZATCA's messages, correction after a rejection, bounded retries, certificate expiry and renewal) is built and tested
on an isolated stack. **Nothing has been sent to any ZATCA or FATOORA endpoint, in any environment.** No device is
onboarded. Production stays off (`acc_zatca_config.production_enabled = false`).

Sources for everything below: the code in `apps/accounting`, migrations `supabase/acc-schema-v15-zatca.sql` and
`supabase/acc-schema-v22-zatca-lifecycle.sql`, the SDK the owner downloaded, and runs on this PC against a throwaway
local database and a stand-in gateway on `127.0.0.1`.

## 1. Validation with the official SDK

### 1.1 Which SDK

| | |
|---|---|
| SDK | ZATCA E-Invoicing Java SDK **238-R3.4.9** (`Apps/global.json`) |
| Owner's copy | `C:\Users\Arshad IAAE\Downloads\zatca-einvoicing-sdk-Java-238-R3.4.9` |
| Jar | `Apps/zatca-einvoicing-sdk-238-R3.4.9.jar`, 23,469,790 bytes, SHA-256 `c6df9277e2916a772bb64be1abff2cb3ccfc2f0f1ca2646a8b97fcb21e330e00`, manifest `Build-Jdk-Spec: 11` |
| KSA rules | `Data/Rules/schematrons/20210819_ZATCA_E-invoice_Validation_Rules.xsl`, SHA-256 `0174d760a54bed2ef25a6f7238ce5165fcca6ecc18a447b4421641aa861188dc` |
| EN 16931 rules | `Data/Rules/schematrons/CEN-EN16931-UBL.xsl`, SHA-256 `378a7a4d697aa96e05edb4649ab4536b33546b8e288453324a5668c3e15735b0` |
| UBL invoice schema | `Data/Schemas/xsds/UBL2.1/xsd/maindoc/UBL-Invoice-2.1.xsd`, SHA-256 `40fae8cb436f3a9506d7acce65ba162caef3b0bed4d5cbc0992b2153ded4edf4` |
| Java the SDK requires | 11 to 14 (its readme: ">=11 and <15") |
| Java used | Eclipse Temurin JRE 11.0.33.1+1, a portable copy; **no Java is installed on this PC** (not on `PATH`, no `JAVA_HOME`) |

The earlier successful runs (2026-12-10) used a copy extracted from the same download. The two were compared file by
file by SHA-256: all 77 files of the earlier copy exist in the owner's folder and 76 are identical, including the jar,
both rule files, the schema and `Apps/global.json`. The one file that differs is `Configuration/config.json` (see
below). The download archive itself is the same file in both places (SHA-256
`587492220afd6666d974762bdb4a7961431e841993884fc3f2a210375a55434c`). So the earlier results and today's are results of
the same SDK build.

Two things about the owner's folder that matter:

- **Its own `Configuration/config.json` cannot be used.** `install.bat` wrote it with broken paths because the Windows
  user folder contains a space (`...\Configuration\IAAE\Downloads\...`). The SDK would not find its schema, rules,
  certificate or key through it. The verification script does not use that file and does not change it.
- It also holds an unpacked copy of the jar (`Apps/zatca-einvoicing-sdk-238-R3.4.9/`, 14,672 files) that is not part
  of the download. Nothing here reads it; only the jar is run.

How the script configures the SDK, without touching the SDK folder: it writes a `config.json` of its own into a work
folder and hands it to the Java process through `SDK_CONFIG` (and `FATOORA_HOME` = the SDK's `Apps` folder) for that
process only. In that file the schema, the two rule files, `Data/Input` and `Configuration/usage.txt` point into the
SDK folder (read only); the certificate, the private key and the previous-hash file point into the work folder. The
certificate and key are generated for the run, are self-signed and synthetic, and the key is deleted when the run
ends. The SDK's own sample certificate and key are not used.

### 1.2 The command

From `apps/accounting`:

```
node scripts/verify-zatca-sdk.js --sdk "C:\Users\Arshad IAAE\Downloads\zatca-einvoicing-sdk-Java-238-R3.4.9" --java "<java.exe, or a Java 11-14 home folder>"
```

or with `ZATCA_SDK_HOME` and `ZATCA_JAVA` (or `JAVA_HOME`) set. Options: `--json <file>` writes the results,
`--out <folder>` and `--keep` keep the work files. The script stops with exit code 2 and a plain message when the SDK
folder or Java is missing, incomplete or the wrong version; it never searches `PATH` and never falls back to another
copy. Exit code 0 means every check passed, 1 means a check failed.

It makes no network connection: the SDK commands used are offline, and Java is started with its HTTP, HTTPS and SOCKS
proxies pointed at a closed port on `127.0.0.1`, so an attempt to connect would fail the run.

For each document it: builds the XML (`lib/zatcaPhase2.js`), chains it to the previous document, hashes and signs it
(`lib/zatcaSigner.js`), compares its hash with the SDK's `-generateHash`, validates the app-signed file with the SDK's
`-validate`, has the SDK sign the same file (`-sign`) and validates that too, and checks that the app's own verifier
accepts the SDK-signed file. Two negative controls must fail: an amount changed after signing, and a wrong
previous-hash file.

### 1.3 Result (run of 2026-12-11, owner's SDK, Java 11.0.33.1)

All checks passed for six document types. "pass" is the SDK's own stage result for the file signed by the app.

| Document type | XSD | EN 16931 | KSA rules | QR | Signature | Previous hash | SDK result |
|---|---|---|---|---|---|---|---|
| Standard tax invoice | pass | pass | pass | not run | not run | pass | PASSED |
| Simplified tax invoice | pass | pass | pass | pass | pass | pass | PASSED |
| Standard credit note | pass | pass | pass | not run | not run | pass | PASSED |
| Standard debit note | pass | pass | pass | not run | not run | pass | PASSED |
| Simplified credit note | pass | pass | pass | pass | pass | pass | PASSED |
| Simplified debit note | pass | pass | pass | pass | pass | pass | PASSED |

Which stages apply to which type: the SDK runs the QR and signature stages for simplified documents only. For standard
documents it prints no such stage, because ZATCA adds the stamp and QR to a standard document when it clears it. This
is the SDK's behaviour, observed in every run; it is not a setting of the script. The app still signs standard
documents, and that signature is checked by the app's own verifier (`verifySignedInvoice`) in the same run.

For all six: the app's hash equals the SDK's hash, the signed file hashes to the same value, each previous hash is the
SDK hash of the document before it, and the SDK-signed file is accepted by the app's verifier. Negative controls: the
altered document FAILED (`hashedXml`, `invoiceSignedDataDigestValue`, `signatureValue`), and the wrong previous hash
FAILED in the PIH stage (`KSA-13`).

### 1.4 What SDK validation is, and what it is not

- **On a Windows laptop** the SDK is a Java program. It is used at development time only, to prove that the XML, the
  hash, the signature and the QR that our code produces are what ZATCA's own tool accepts.
- **In production the app runs on Vercel, which has Node and no Java.** The SDK cannot run there and is not part of
  the app. The app signs and hashes in JavaScript (`lib/zatcaCrypto.js`, `lib/zatcaSigner.js`): secp256k1 keys, the
  CSR, the C14N 1.1 invoice hash, the XAdES signature and the nine-tag QR. The script above is the bridge between the
  two: it shows the JavaScript output is accepted by the Java SDK.
- **SDK acceptance does not prove FATOORA communication.** The SDK never talks to ZATCA. It does not test the OTP, the
  compliance or production CSID calls, the credentials, the request headers, clearance or reporting, ZATCA's own
  server-side checks (for example a certificate ZATCA did not issue is rejected there, and the test certificate used
  here would be), or the renewal call. Those are proven only by onboarding a device in the simulation environment.

## 2. Document lifecycle in the app

Migration `supabase/acc-schema-v22-zatca-lifecycle.sql` (additive; it needs v15, and in release order it comes after
v21; then run v20 again, the function grant sweep). It must be applied **before** this code is deployed: the code
reads the new columns. The whole order (structure mirror, v05 to v17, erp v02, v18, v19, v20, v21, v22, v22 a second
time, v20 again) was rehearsed on a throwaway PostgreSQL 17 database.

### 2.1 Status of one document

`GET /api/invoices/<id>/zatca/status` (optional `?doc=credit_note` or `?note=<note id>`), for anyone who may view the
invoice. It answers for the active environment: eligible or not, prepared or not, status, environment, counter (ICV),
place on the hash chain (which document it follows and whether its previous hash really is that document's hash),
ZATCA's last answer with its messages, the 24-hour limit, and the next step. It never returns XML, a key or a secret.
`components/ZatcaDocumentStatus.js` shows it (English and Arabic; loading, empty, not-eligible and error states).

### 2.2 Rejection and correction

Every sending attempt is logged with ZATCA's messages (`acc_zatca_submission_events`, append-only). A rejected
document is never sent again as it is. What happens next depends on what ZATCA refused:

| ZATCA refused | Remedy | In the app |
|---|---|---|
| The stamp, the chain values, or the **seller details** (they come from Settings and the device certificate, not from the document) | Correct the cause, then sign the **same document** again | **Re-issue**: same document number and amounts, a new counter and a new UUID, chained after the latest document |
| Something the **posted document itself** says: buyer, lines, amounts, VAT, dates, the reason of a note | A posted document is not edited | A **credit note** for the invoice and a **new invoice**; re-issue is offered only with an explicit confirmation |
| A reason the app cannot place | A person decides between the two | Both are described; re-issue needs confirmation |

The placement follows the rule texts of the SDK's KSA rules file (`lib/zatcaLifecycle.js classifyFinding`). A re-issue
never reuses a counter and never breaks the chain: the rejected row keeps its counter and its hash, the replacement
takes the next counter on the current head, a rejected row can be replaced once, and only one revision of a document
can be open at a time. How a rejected document and its credit note are to be reported is a question for the tax
adviser; the app prepares a document only when asked.

### 2.3 Retries

Only a **transport failure** is retried automatically: no answer, a timeout, HTTP 5xx, 408 or 429. At most 8 automatic
attempts, with a wait that doubles from one minute (capped at six hours); the same signed bytes are sent each time.
Every other answer that is not a verdict (401, 403, 404, 409, 3xx ...) is **held**: it is not scheduled again and the
scheduler skips it until an administrator presses Retry. This is a change from the first version, which also retried
401 automatically.

### 2.4 Certificate expiry and renewal

Days left and a state (valid; notice at 60 days, warning at 30, critical at 7; expired) are computed from the
certificate itself. They are shown on Settings → Integrations → ZATCA and are part of the JSON the scheduled route
`/api/cron/zatca-queue` returns (`certificates`). An expired certificate signs nothing.

Renewal (same page, "Certificate and renewal"): **Start renewal** creates a new key and a new CSR for the same device
identity, locally. The owner enters a new OTP from the Fatoora portal; the app sends the CSR with the OTP,
authenticated with the certificate being replaced; the new certificate, key and secret replace the old ones in one
statement and the old certificate is retired (`acc_zatca_certificates` keeps the history). The invoice chain is not
touched: the counter and the previous hash belong to the environment, not to the certificate. If ZATCA refuses,
nothing changes.

The device key and the CSID secrets are stored only encrypted, with a key derived from `INTEGRATION_ENCRYPTION_KEY`
(or `JWT_SECRET` when that is not set). If that variable is changed after onboarding, the stored key can no longer be
read and the device has to be onboarded again.

### 2.5 Safeguards that stay in place

- `production_enabled` is false by default and no screen or API turns it on. A database flagged as test can never have
  it on (CHECK constraint). A labelled non-production copy of the app never sends to a ZATCA host.
- Only posted documents created in this app are eligible. Imported SmartLife documents are refused by the app and,
  since v22, by a database trigger as well.
- In production a document that carries a test marker is neither prepared nor sent: a placeholder VAT number
  (`399999999xxxxxx`, `300000000000003`, `311111111111113`), a seller name containing `SYNTHETIC`, `TEST ONLY` or
  `TEST COMPANY (isolated)`, or a document number starting `CMP-` or containing `-SYN-`. The app refuses first; the
  database refuses to hand such a row out for sending. Buyer names and line texts are not looked at, because a real
  customer or product may carry such a word.
- Tests talk only to an in-process fake or to a stand-in on `127.0.0.1`.

### 2.6 How it was checked

| What | Command | Result on 2026-12-11 |
|---|---|---|
| Unit and PGlite tests | `npm run test:zatca` (`node --test lib/zatca*.test.js`, from `apps/accounting`) | 111 passed; the 7 tests of the next line are skipped when no server is named |
| Real concurrent connections | the same command with `ZATCA_PG_PSQL`, `ZATCA_PG_DATABASE` (a throwaway `af_zatca2_*` database) and the `PG*` variables set | 118 of 118, the 7 of `lib/zatcaLifecycle.pg.test.js` on PostgreSQL 17 |
| End to end through the app | harness `zatca-app2-check.ps1` on a second isolated stack (own database, own app on `localhost:3170`) | 90 of 90: the original 50 and 40 lifecycle checks |
| SDK | `npm run verify:zatca-sdk -- --sdk ... --java ...` | 6 document types, all checks passed |
| Build | `next build` into a new dist folder | succeeded, no warnings |

The concurrency proof on real PostgreSQL: 8 sessions storing 40 documents at once (counters 1..n, one chain), the same
document from 10 sessions (stored once), one attempt handed to one of 10 sessions and recorded once, 8 sessions
re-issuing one rejected document while 8 others store new ones (one replacement, no gap), and direct inserts racing
for one counter (one stored, five refused by the unique indexes).

## 3. Onboarding in the simulation environment: what the owner does

Not done yet. These steps make real calls to ZATCA's simulation gateway, so they are the owner's to take.

Before starting:

1. Migrations v15 and v22 are applied to the production database, then v20 again, and this code is deployed.
2. Settings holds the company name, the VAT number and the structured national address (street, 4-digit building
   number, district, city, 5-digit postal code). The CSR is built from Settings only; nothing is defaulted.

Steps:

1. **Device fields.** In the app: Settings → Integrations → ZATCA. Choose the environment **Simulation**. Fill
   "1. Device fields" and press **Save fields**.
2. **CSR.** Press **Generate CSR**. This is local; nothing is sent.
3. **OTP.** Sign in to the Fatoora portal (`fatoora.zatca.gov.sa`) with the company's ZATCA (ERAD) account, open the
   **Fatoora Simulation Portal**, choose **Onboard New Solution Unit/Device**, ask for one OTP and generate it. The
   code has 6 digits. According to ZATCA's portal manual it is valid for **one hour** and for one device; the portal
   shows the expiry next to the code, and that is the value to trust. (Portal labels are from ZATCA's manual and were
   not checked against the live portal from here.)
4. **Enter the OTP in the app**: same page, "3. Compliance CSID", field "One-time password (OTP) from the Fatoora
   portal", then **Request compliance CSID**. The OTP is sent once and is not stored.
5. **Compliance check.** Press **Run compliance check**. The app signs and sends six sample documents (100.00 + 15%
   VAT, numbered `CMP-...`, addressed to ZATCA's sample buyer number). They are samples, not sales.
6. **Simulation CSID.** Press **Request production CSID** (the signing certificate of the simulation environment).
7. Press **Make active** for Simulation. From then on "Prepare for ZATCA" on an invoice signs for simulation, and an
   administrator sends from the same settings page.

For a renewal later: on the portal choose **Renew Existing CSID** to get the OTP, and enter it under "Certificate and
renewal" on the same page of the app.

### CSR field values the app will send

The app builds the CSR from Settings (`acc_settings`) and the device fields typed on the page. The production
Settings could not be read from here, so the right-hand column says where each value comes from and what is known.

| CSR field | Comes from | Value |
|---|---|---|
| Organization name (O) | Settings: company name | The repo's built-in invoice identity is `ALFAROOQUE WOOD WORKS FACTORY` (`lib/invoiceCompany.js`). The CSR uses what is saved in Settings: **to be confirmed by the owner** that it is the legal name on the VAT certificate |
| Organization identifier (VAT number) | Settings: VAT number | The repo's built-in value is `312048700900003` (`lib/invoiceCompany.js`). The CSR uses what is saved in Settings: **to be confirmed by the owner** against the VAT certificate |
| Country (C) | Settings: seller country code | `SA` |
| Location address | Settings: building number, street, district, city | **To be confirmed by the owner.** The repo holds only the free-text address `Bahara, Jeddah, Saudi Arabia`; the structured national address is not in the repo |
| Common name (CN) | Device field "Device name" | **To be confirmed by the owner** |
| Serial number | Device fields, as `1-<Solution name>|2-<Model or version>|3-<Device serial number>` | **To be confirmed by the owner** (all three parts) |
| Organization unit (OU) | Device field "Branch name" (for a VAT-group member: its 10-digit TIN) | **To be confirmed by the owner** |
| Invoice type | Device field "Document types" | **To be confirmed by the owner**: `1100` standard and simplified, `1000` standard only, `0100` simplified only |
| Business category | Device field "Business category" | **To be confirmed by the owner** |
| Certificate template | The environment | `PREZATCA-Code-Signing` for simulation (`TSTZATCA-Code-Signing` sandbox, `ZATCA-Code-Signing` production) |

The commercial registration number is not part of the CSR. It appears on each invoice as the seller identification;
the repo's built-in value is `4031098279` (`lib/invoiceCompany.js`), and Settings overrides it when set: to be
confirmed by the owner. Letters, digits, spaces and hyphens only in the device fields; the page refuses the characters
ZATCA's CSR rules forbid.

## 4. Not verified

- Any call to ZATCA: OTP, compliance CSID, compliance check, production CSID, reporting, clearance. The endpoints and
  headers follow ZATCA's developer-portal documentation; the SDK confirms only the body of the invoice request.
- The renewal call (`PATCH /production/csids` with the OTP and the new CSR). It follows the same documentation and was
  exercised only against the local stand-in.
- Whether ZATCA accepts a document that was signed with a certificate that has since been renewed. Such a document
  keeps its signed bytes; if ZATCA rejects it, it is re-issued.
- Whether ZATCA accepts the same document number again after a rejection. The re-issued XML has a new UUID, counter
  and hash; if ZATCA requires a new number, the remedy is the credit note and new invoice path.
- The classification of ZATCA's findings beyond the rule texts in SDK 238-R3.4.9; ZATCA's gateway may return codes the
  SDK does not have. Those are shown as "a person decides".
- The OTP validity and the portal's menu labels, which come from ZATCA's manual, not from the live portal.
- The production Settings values (company name, VAT number, national address) and the production database state.

### WW-03 seller identity verified 2026-12-20
Accounting settings and native document defaults use شركة اسماعيل الفاروقي للصناعات الخشبية ذات مسؤولية محدودة شركة شخص واحد and the Chamber English name Ismail Al-Farouqi Wooden Industries Company. VAT 312048700900003 and CR 4031098279 match the VAT certificate. Unified national number 7003731168 is distinct. Owner selected 4974 Jeddah 664 (جدة 664), 3rd Industrial City, Jeddah 22766-9527, JNIA4974. Both address proofs match, latest expired 2025-11-08. VAT certificate shows a different address (23838). Confirm portal data before onboarding. Supersedes earlier missing-street notes. No fiscal activation.

2026-12-20 follow-up. Live Accounting English setting now reads Ismail Al Farooque Wooden Industries Company. Match this spelling in templates. Native sales print/PDF and WhatsApp now require an accepted production QR (including accepted with warnings). Use cleared XML for clearance and signed XML for reporting. Notes fetch their own QR. No fallback to Phase 1. The six offline SDK cases passed, standard QR/signature stages omitted by SDK. This does not establish live clearance, reporting, or cutover readiness.

### ZATCA secret storage, 2026-12-20
Accounting Production has a sensitive ZATCA_ENCRYPTION_KEY (32 random bytes encoded as hex). The device table was empty before provisioning. Accounting uses lib/zatcaSecrets.js with AES-256-GCM, a versioned key identifier and environment binding. Never overwrite this key or roll back to the JWT-based reader with enrolled devices. Rotation requires a verified re-encryption procedure. Other integrations retain their own configuration. Offline SDK six-case validation and seven isolated PostgreSQL 17 concurrency tests passed. Fiscal activation remains separate.

### WW-03 status on 2026-12-21

- Simulation and production CSIDs are onboarded. Each environment's six official compliance samples passed. The production certificate expires on 2031-12-19. The simulation certificate expires on 2028-12-20.
- The active environment is Sandbox. The production connection and native fiscal issuing switches are off. The production store contains no native sales submissions.
- `supabase/acc-zatca-production-claim.sql` was applied with owner approval. The live function body matched the staged patch and retained the existing service-role-only access through the application. Fiscal switches stayed off. An uncertain production attempt remains held for reconciliation using its original UUID, hash and audit history.
- Before authorizing cutover, the owner or accountant must confirm the posting mappings and approve a Saudi cutover timestamp. Compare the final SmartLife register against native sales before setting the approved activation time. Keep SmartLife history and its original credentials intact.
- After fiscal activation the scheduled job can recover a committed native invoice or note whose submission was never prepared. It uses the normal eligibility and preparation checks, with no second journal entry. An existing submission is excluded from recovery. Review recovery errors in the scheduler results and use the document's ZATCA status to investigate. If an attempt exists and the outcome is uncertain, check with ZATCA before taking further action. Keep the original document, number, signed XML, UUID and hash.

### FATOORA Simulation completed 2026-12-20
WW-03 device Alfarooque-ERP-1 (1100) was onboarded through Accounting Settings on deployment dpl_2Fd8u8o6Nki9qfm4Tv8wji3yVpua (9b19342). All six simulation compliance responses were HTTP 200, validation PASS. ICV 1–3 standard and 4–6 simplified cover invoice, credit note and debit note respectively. Stored signatures, QR contents, invoice hashes and links between consecutive documents verified. No invoice or note IDs were attached. Simulation certificate expires 2028-12-20 13:09:36 UTC. Do not regenerate its CSR. Active environment stayed sandbox. This supersedes older statements that no ZATCA calls have been made. Production onboarding and fiscal cutover remain separate.

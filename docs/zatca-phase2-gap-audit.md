# ZATCA Phase 2 (FATOORA) gap audit: Accounting app

Date: 2026-12-17. Read-only audit. No code was changed. Nothing was written to production. Nothing was committed.
Nothing was sent to ZATCA.

Scope: every ZATCA file in `apps/accounting` (`lib/zatca*.js`, `lib/zatcaDocuments.js`, `lib/sourceZatcaArtifacts.js`,
the ZATCA API routes, settings page and invoice components), migrations `supabase/acc-schema-v15-zatca.sql`,
`acc-schema-v22-zatca-lifecycle.sql` and `acc-schema-v24-source-zatca-artifacts.sql`, and the ZATCA sections of
`docs/accounting-cutover-readiness.md` (sections 5a, 11, 12).

All file references are relative to the repository root. Line numbers are as of commit `b7d9fa6`.

## 0. Official sources used

Only zatca.gov.sa and its developer-portal documents were used. The text of S1, S2 and S5 was extracted locally from
the official PDF files. The tables below quote those extracts.

| Id | Document | Version / date seen | URL |
|---|---|---|---|
| S1 | E-invoicing Detailed Technical Guidelines | Version 2, Nov 2022 (current English edition linked from the Educational Library) | https://zatca.gov.sa/en/E-Invoicing/Introduction/Guidelines/Documents/E-invoicing-Detailed-Technical-Guideline.pdf |
| S2 | Security Features Implementation Standards | Version 1.2, 2023-05-19 (listed on the Security requirements page, page last updated 10 Aug 2026) | https://zatca.gov.sa/ar/E-Invoicing/SystemsDevelopers/Documents/20230519_ZATCA_Electronic_Invoice_Security_Features_Implementation_Standards_vF.pdf |
| S3 | Electronic Invoice XML Implementation Standard | vF, 2023-05-19 (listed on the E-Invoice specifications page, page last updated 12 Jan 2026) | https://zatca.gov.sa/ar/E-Invoicing/SystemsDevelopers/Documents/20230519_ZATCA_Electronic_Invoice_XML_Implementation_Standard_%20vF.pdf |
| S4 | Electronic Invoice Data Dictionary | vF, 2023-05-19 (same page as S3) | https://zatca.gov.sa/ar/E-Invoicing/SystemsDevelopers/Documents/20230519_EInvoice_Data_Dictionary%20vF.xlsx |
| S5 | Developer Portal User Manual | Version 2, June 2022 | https://zatca.gov.sa/en/E-Invoicing/SystemsDevelopers/ComplianceEnablementToolbox/Documents/Developer%20Portal%20User%20Manual.pdf |
| S6 | Developer Portal Manual | Version 3, Nov 2022 (found, larger than the fetch limit, not read) | https://zatca.gov.sa/en/E-Invoicing/Introduction/Guidelines/Documents/DEVELOPER-PORTAL-MANUAL.pdf |
| S7 | E-Invoicing Developer Portal (sandbox and API documentation) | live site, linked from the Systems developers page (page last updated 10 Aug 2026) | https://sandbox.zatca.gov.sa/ |

Limits of this audit:

- The text of S3 (XML Implementation Standard) could not be extracted in this session. The KSA rule numbers below are
  the rule numbers the code uses. The official SDK 238-R3.4.9 validated the generated XML against them
  (`docs/accounting-cutover-readiness.md:530`). They were not re-read from S3 itself.
- The exact gateway paths and the `Clearance-Status` header were not found in the S5 text. S6 and the Swagger
  pages on S7 hold them, and neither was read. The code's own note says the same
  (`apps/accounting/lib/zatcaApi.js:10-11`, `docs/accounting-cutover-readiness.md:339-340`). The first sandbox or
  simulation call confirms them.
- No production database was read. Statements about what production holds come from the readiness document
  (2026-12-14).

## 1. Requirement-by-requirement status

Status key: **Implemented** = built and checked offline (unit tests, local stand-in for the gateway, official SDK).
**Partial** = built, but a requirement is missing or deviates. **Missing** = not built.
"Unverified live" means it has never run against a real ZATCA gateway (row 29).

| # | Requirement (source) | Status | Evidence | Gap |
|---|---|---|---|---|
| 1 | Standard (B2B) documents are cleared before they are shared with the buyer. The cleared document carries ZATCA's stamp and QR (S1 §4.3.2 outcome table; S5 sandbox clearance: "document is returned with test ZATCA stamp and QR code") | **Partial** | Clearance call `apps/accounting/lib/zatcaApi.js:90`. Cleared XML decoded and stored `zatcaApi.js:137-141`, `apps/accounting/lib/zatcaStore.js:487-507`. Hash of the cleared XML checked `zatcaStore.js:492-495`. Download `apps/accounting/app/api/settings/integrations/zatca/submissions/[id]/xml/route.js:15-18` | Nothing stops a posted standard invoice from being printed or shared before clearance. Preparing is a manual button, and posting does not call it (`apps/accounting/app/api/invoices/[id]/zatca/route.js:7-8`, `apps/accounting/components/NativeDocumentDetail.js:169-176`). The printed document never uses the cleared XML's QR (row 13) |
| 2 | Simplified (B2C) documents are reported within 24 hours (S1 §4.3.1: "submit … using the Reporting API within 24 hours") | **Partial** | Reporting call `zatcaApi.js:88`. 24-hour deadline stored and shown `zatcaStore.js:41,62-72,477,652-659`. Scheduler every 30 minutes `apps/accounting/vercel.json:5-10`, `apps/accounting/app/api/cron/zatca-queue/route.js:27-36` | The clock starts at issue, but a document is queued only when someone presses "Prepare for ZATCA". A posted invoice that nobody prepares is never reported, and no alert names it |
| 3 | Credit and debit notes (381/383) reference the original invoice and state the reason (BR-KSA-56, BR-KSA-17) | **Implemented** | `apps/accounting/lib/zatcaPhase2.js:76,78,84` (type code, BillingReference, InstructionNote). Local checks `zatcaPhase2.js:114-115`. Document loading `apps/accounting/lib/zatcaDocuments.js:42-56,85-96` | None found |
| 4 | UBL 2.1 structure: ProfileID `reporting:1.0`, ID, UUID, IssueDate/IssueTime, InvoiceTypeCode with 7-character name, SAR currencies, ICV/PIH/QR references, cac:Signature, supplier/customer parties, two TaxTotal blocks, LegalMonetaryTotal, lines with RoundingAmount (S3, S4) | **Implemented** | `zatcaPhase2.js:52-91`. Signer inserts UBLExtensions, QR reference and cac:Signature `apps/accounting/lib/zatcaSigner.js:354-357,434`. Official SDK 238-R3.4.9 passed all six document types on XSD, EN 16931, KSA rules, QR, signature and PIH (`docs/accounting-cutover-readiness.md:530`; `apps/accounting/scripts/verify-zatca-sdk.js`) | None found for the document types built (domestic, 15 %, line discounts) |
| 5 | KSA content rules beyond the basic case (S3 BR-KSA rule set) | **Partial** | Local subset `zatcaPhase2.js:97-143` | (a) PaymentMeansCode is always `10` (cash) at `zatcaPhase2.js:84`, whatever the real payment method. (b) Supply date (ActualDeliveryDate) is always the issue date at `zatcaPhase2.js:83`. (c) Zero-rated, exempt and out-of-scope lines are refused at `zatcaPhase2.js:127`: no exemption reason codes exist. (d) "Standard" means only "the buyer has a VAT number" at `zatcaPhase2.js:61`, so a B2B buyer without a VAT number (identified by CRN or another scheme) cannot get a standard invoice. No buyer PartyIdentification is written (`zatcaPhase2.js:38` covers the supplier only). (e) InvoiceTypeCode subtype flags 3-7 (third party, nominal, export, summary, self-billed) are always 0 at `zatcaPhase2.js:76`. (f) Unit code is always `PCE` |
| 6 | Invoice counter (ICV): sequential, never reused (S1 FAQ: "Invoice counter value should not be re-used") | **Implemented** | Chain head per environment, locked with `for update`: `supabase/acc-schema-v15-zatca.sql:78-84,153-183`. Unique (environment, icv): `v15:120`. Use `zatcaStore.js:462-484` | One chain per environment means one EGS unit per environment (row 27) |
| 7 | Previous invoice hash (PIH) chaining. The first PIH is the hash of "0". Rejected documents stay in the chain (S1 FAQ: "The PDH must be maintained even in the case of documents which were rejected") | **Implemented** | Seed `zatcaPhase2.js:19-20`, `v15:80-82`. Unique (environment, previous_hash) `v15:121`. Re-issue chains on the current head, after the rejected document `zatcaStore.js:784-794` | Compliance samples (row 15) take counters and hashes from the same environment chain. Confirm on simulation that ZATCA accepts this |
| 8 | UUID: unique per document. A corrected document gets a new UUID (S1 FAQ: "UUID and ICV should not be re-used") | **Implemented** | Invoice or note id `zatcaDocuments.js:44-48`. Derived UUID for full-reversal credit notes `zatcaDocuments.js:27-31`. New UUID per re-issue `zatcaStore.js:790-791`. Format check `zatcaPhase2.js:116` | None found |
| 9 | SHA-256 invoice hash over the canonical XML (C14N 1.1) without UBLExtensions, cac:Signature and the QR reference (S1 §5.1; S2) | **Implemented** | `zatcaSigner.js:189-200`. Self-check that the signed document hashes to the signed value `zatcaSigner.js:438-439`. Equal to SDK `-generateHash` (header comment `zatcaSigner.js:7-16`) | None found |
| 10 | ECDSA signature on secp256k1 (S2: stamps "defined according to the ECDSA standard"; S5: SDK uses secp256k1 "as per ZATCA security regulations") | **Implemented** | Key generation `apps/accounting/lib/zatcaCrypto.js:145,174-181`. Only secp256k1 accepted `zatcaCrypto.js:164-166`. Signing `zatcaSigner.js:425` | None found |
| 11 | XAdES enveloped signature: signed properties (signing time, certificate digest, issuer and serial). Everything except the QR is signed (S2 §11-13, EN 319 132-1) | **Implemented** | `zatcaSigner.js:264-352,361-370,426-437`. Local verification `zatcaSigner.js:449-512`. Signing time is the server clock written as Saudi time, as the SDK does (S2 §13: "based on the clock of the EGS") | None found |
| 12 | QR payload, TLV tags 1-8, plus tag 9 (signature of the stamp by ZATCA's CA) for simplified documents and their notes (S2 Table 3; S5 §6) | **Implemented** (generation) | `zatcaSigner.js:221-235`. Tag 9 only when the type name starts with `02` `zatcaSigner.js:385,428-432`. Stored per submission `zatcaStore.js:476` | Lengths use BER (`0x81 nn` above 127 bytes) at `zatcaSigner.js:205-210`. S2 describes one length byte. The two agree for every field shorter than 128 bytes; a seller name of 128 bytes or more would differ. The SDK accepted the current output |
| 13 | The QR on the document given to the buyer is the Phase 2 QR. For a standard invoice this is the one in ZATCA's cleared XML; for a simplified invoice it is the one in the signed XML (S2 Table 3; S5 clearance answer) | **Missing** | The native invoice screen and print call `/api/invoices/[id]/qr` (`NativeDocumentDetail.js:85-86,400-403`). That route builds the 5-tag Phase 1 code `apps/accounting/app/api/invoices/[id]/qr/route.js:6,26-35` | The stored Phase 2 QR (`acc_zatca_submissions.qr`) and the cleared XML are never shown or printed. Historical SmartLife invoices are correct: they reprint the archived original (`apps/accounting/lib/sourceZatcaArtifacts.js`, v24) |
| 14 | CSR (PKCS#10) with CN, EGS serial `1-…|2-…|3-…`, organizationIdentifier = 15-digit VAT number, OU (10-digit TIN for VAT group members), O, C, invoice type 4 flags, location (registeredAddress), industry (businessCategory), template name per environment. All fields mandatory (S2 Table 1 §2.2.2; S1 §3.3.3) | **Implemented** | `zatcaCrypto.js:185-253` (byte-identical to the SDK's CSR info, `zatcaCrypto.js:6-8`). Device fields and checks `zatcaStore.js:76-135`. Nothing defaulted `zatcaStore.js:103-118` | Location is built from the full street address (`zatcaStore.js:130`). S2 says "Preferably the Short Address from Saudi National Address". Optional, owner item C1 |
| 15 | OTP from FATOORA leads to the compliance CSID. OTP valid 1 hour, up to 100 per request (S1 §3.3.2: "OTPs are valid for 1 hour") | **Implemented** (unverified live) | `zatcaApi.js:79`, `zatcaStore.js:436-460` (6-digit check, key/certificate match, OTP neither stored nor logged). UI `apps/accounting/app/(protected)/settings/integrations/zatca/page.js:358-359`. Route `apps/accounting/app/api/settings/integrations/zatca/route.js:43-49` | None in code. Needs the owner's FATOORA login (section 3) |
| 16 | Compliance checks must pass before the production CSID (S1 §3.3.4). For invoice type 1100: standard and simplified invoice, credit note and debit note, six samples | **Implemented** (unverified live) | Samples `zatcaStore.js:176-209`. Run, stop on first transport failure, pass only if all six are accepted `zatcaStore.js:511-540` | See row 7 (samples share the environment chain) |
| 17 | Production CSID from the compliance request id, then Basic authentication `token:secret` and `accept-version: v2` (S5: "Basic Authentication header with CSID as the user and Secret as the password … accept-version: v2") | **Implemented** (unverified live) | `zatcaApi.js:48,64,83`, `zatcaStore.js:543-562` | None in code |
| 18 | CSID renewal with a new CSR and a fresh OTP (S1 §3.2.2, §3.3.5) and expiry monitoring | **Implemented** (unverified live) | `zatcaApi.js:84-86` (PATCH). `zatcaStore.js:332-397`. Certificate history `supabase/acc-schema-v22-zatca-lifecycle.sql:268-300`. Expiry thresholds 60/30/7 days `apps/accounting/lib/zatcaLifecycle.js:24-48`, reported by the scheduler `cron/zatca-queue/route.js:34` | None in code |
| 19 | Revocation of a CSID after key compromise (S1 §3.2.3, §3.3.7; S2: revoke "If the taxpayer believes that the private key … was stolen or otherwise compromised") | **Missing** | No revoked state for a device or certificate (`v15:57-58` statuses; v22 certificate statuses active/retired) | Revocation itself is done in the FATOORA portal. The app has no way to record it and stop signing with that certificate |
| 20 | Certificate revocation check (CRL/OCSP) before stamping (S2 §14; CRLs valid for 7 days) | **Missing** | Only the validity dates are checked `zatcaStore.js:150-158,593-595` | Low priority while there is one cloud unit. List it for completeness |
| 21 | API environments: developer-portal sandbox, simulation, core (S5; S7) | **Implemented** | `zatcaApi.js:13-17`. Guards `zatcaApi.js:32-46`: a test database reaches only a loopback stand-in; production needs `production_enabled`, a non-test database and no non-production label (`zatcaStore.js:164-171`, `v15:42-51,160-161`) | Paths and headers unverified offline (see Limits) |
| 22 | Error and warning handling: an error means rejected, a warning means accepted (S1 FAQ "difference between error and warning"). 303 means clearance is disabled: send standard documents with the Reporting API (S1 FAQ; S5) | **Partial** | 200/202/400 mapping `zatcaApi.js:121-152`. Messages stored per attempt `v22:139-165`. Bilingual correction guidance `zatcaLifecycle.js:80-190`. Status panel `apps/accounting/components/ZatcaDocumentStatus.js` | A 303 answer becomes `failed`/held (`zatcaApi.js:147-151`, `redirect: 'manual'` at `zatcaApi.js:63`). The documented fallback (send the same signed standard document with the Reporting API) is not built |
| 23 | Retry of transport failures without changing the document | **Implemented** | Only no answer, timeout, 5xx, 408 and 429 are retried automatically; at most 8 tries; back-off 1 minute doubling to 6 hours `zatcaApi.js:115-119`, `zatcaStore.js:37-60,496-505`. Single claim under a row lock `v15:186-200`. Scheduler as in row 2 | None found |
| 24 | Rejected document: fix it and submit a new document with a new hash, UUID, ICV and timestamp. Simplified: the invoice date stays the transaction date. Standard: "The date on invoice should be updated as non-cleared invoice is not considered as a valid Tax Invoice" (S1 FAQ) | **Partial** | Re-issue `zatcaStore.js:753-794` (new UUID, new ICV, chained on the current head, rejected row unchanged). Database side `v22:224-266` | A re-issued standard document keeps the original issue date and time (`document.input` reused at `zatcaStore.js:791`; date from `zatcaPhase2.js:30-34`). It also keeps the same document number. Confirm in simulation whether ZATCA accepts a repeated number |
| 25 | Keep the submitted XML and ZATCA's answers | **Implemented** | `signed_xml`, `qr`, `invoice_hash`, `zatca_response`, `cleared_xml` `v15:103-112`. Signed content immutable (trigger) `v15:131-147`. Append-only attempt log `v22:139-165`. Secrets stripped from stored answers `zatcaApi.js:109-113` | No retention or backup rule is written down for `acc_zatca_*` (same rule as the rest of the books) |
| 26 | Private key and CSID secret protected (S2 §8-9: "reasonable techniques to protect their signing key pair … disk encryption") | **Partial** | AES-256-GCM ciphertext columns `v15:68-75`. Encrypt/decrypt only inside the repository `zatcaStore.js:808-846`. RLS on with no policies, service role only `v15:205-227`. Public certificate history holds no key (`v22` comment lines 18-21) | The encryption key falls back to `JWT_SECRET` when `INTEGRATION_ENCRYPTION_KEY` is unset (`apps/shared/integrationPlatform.js:202-206`). Rotating either variable makes the stored private key unreadable, and no key id is stored. It was not checked whether `INTEGRATION_ENCRYPTION_KEY` exists in the af-accounting Production environment (owner item D2) |
| 27 | One CSID per EGS unit. Each unit has its own counter and hash chain (S1 §3.2.1; S2 EGS identification) | **Partial** | One device row and one chain per environment `v15:55-56,78-84` | Enough for one cloud unit. More branches or POS units need a device id in the device, chain and submission tables |
| 28 | Historical (SmartLife) invoices are never resubmitted, re-signed or marked cleared | **Implemented** | Application refusal `zatcaDocuments.js:79`. Database trigger `v22:94-107` (`ACC:ZATCA_NOT_NATIVE`). Originals kept read-only, never submitted `supabase/acc-schema-v24-source-zatca-artifacts.sql:9-11,48-49` | See section 4 |
| 29 | Onboarding and issuing exercised against ZATCA (sandbox, then simulation) | **Missing** | Only a loopback stand-in so far (`docs/accounting-cutover-readiness.md:334-336`) | Every "unverified live" row above depends on this |

**Counts (29 rows): Implemented 18, Partial 7, Missing 4.**

- Implemented: rows 3, 4, 6, 7, 8, 9, 10, 11, 12, 14, 15, 16, 17, 18, 21, 23, 25, 28.
- Partial: rows 1, 2, 5, 22, 24, 26, 27.
- Missing: rows 13, 19, 20, 29.

Six of the implemented rows (15, 16, 17, 18, 21 and the gateway half of 23) are unverified live.

## 2. What can be built now without the owner (in build order)

Each step is small and testable. The usual tests apply: `node --test` on the `lib/zatca*.test.js` files, the isolated
loopback stack (`lib/zatcaTestkit.js`) and the official SDK (`scripts/verify-zatca-sdk.js`). No step switches on
production or posting. Native invoice issuing stays off (`apps/accounting/lib/nativeDocuments.js:45`).

1. **Phase 2 QR on the native document (row 13).** The document view and print take the QR from the latest accepted
   submission: the signed QR for simplified documents, the QR inside the cleared XML for standard ones. With no
   accepted submission, the page shows "not cleared / not reported" and no tax-invoice QR. Test: unit test on the
   QR selection, plus a print-page check on the isolated stack.
2. **Standard invoice not shareable before clearance (row 1).** Print, PDF and e-mail of a standard native invoice
   are refused until it is `accepted`/`accepted_with_warnings`. Test: route tests for each state.
3. **Prepare and submit on posting (rows 1, 2).** When the invoice is posted (only possible once the existing
   switches are on), prepare it in the same request. Clear standard documents at once; queue simplified ones for
   the scheduler. Overdue unprepared or unsent simplified documents appear on the deadline list. Test: isolated stack
   with the loopback stand-in (accepted, rejected, timeout, 5xx).
4. **303 fallback (row 22).** On 303 from clearance, send the same signed standard document with the Reporting API,
   and record both attempts. Test: stand-in answering 303.
5. **Re-issue date for standard documents (row 24).** A re-issued standard document gets the re-issue date and time.
   A simplified one keeps the transaction date. Test: unit test plus SDK validation of both.
6. **Dedicated encryption key (row 26).** ZATCA secrets require `INTEGRATION_ENCRYPTION_KEY` (no `JWT_SECRET`
   fallback) and store a key id. This is shared code: add an opt-in parameter so the other consumers
   (smartlife/whatsapp in accounting, crm, inventory, projects, quotation) behave exactly as before, then build every
   affected app. Test: encrypt/decrypt, refusal without the variable.
7. **Revoked state (row 19).** An administrator action "certificate revoked in FATOORA" marks the device revoked
   and stops preparing and sending. Optionally add a CRL check (row 20). Test: store tests.
8. **XML coverage (row 5), each item behind its own SDK test:** payment means from the recorded payment method;
   a supply-date field on the invoice (defaulting to the issue date only when the user leaves it empty);
   zero-rated, exempt and out-of-scope lines with exemption reason code and text; a standard invoice for a B2B buyer
   without a VAT number (buyer identification scheme and value); the export subtype flag. Build only the items the
   owner's answers in section 3 (item E) show are needed.
9. **Several EGS units (row 27).** Only if the owner names more than one unit: add a device id to the device, chain
   and submission tables (additive migration).
10. **Developer-portal sandbox run (rows 15-18, 21, 29).** S5 says the sandbox tests the CSID calls without
    compliance checks. It needs no taxpayer OTP from FATOORA; the OTP value the sandbox accepts is given in the
    developer portal's API documentation (S7), which this audit did not read. The code refuses real ZATCA hosts from
    a test database (`zatcaApi.js:39-43`), so the run needs either the production database (sandbox rows, separate
    chain) or a non-test staging database. Both need owner approval (item D1). Record every path, header and
    response shape it confirms.

## 3. Information and actions needed from the owner (one list)

"Held" means a value exists in the repository or configuration; it was not printed here. The owner should confirm
held values are current. Variable names were checked: `NEXT_PUBLIC_COMPANY_NAME_EN`, `_NAME_AR`, `_ADDRESS_EN`,
`_ADDRESS_AR`, `_CR`, `_VAT`, `_PHONE`, `_EMAIL`, `_WEBSITE` and `NEXT_PUBLIC_COMPANY_TIMEZONE_OFFSET` are read by the
app. None of them is set in `apps/accounting/.env.local` or `.env.example`. The values in use are the code defaults
in `apps/accounting/lib/invoiceCompany.js:7-17`, unless Vercel overrides them (not checked).

**A. Taxpayer identity**

- A1. VAT registration number. *Held* (default `invoiceCompany.js:13`). Confirm it, and say whether it is a VAT
  group number (11th digit 1). A group member needs its own 10-digit TIN as the CSR organization unit.
- A2. Commercial registration (CR) number. *Held* (default `invoiceCompany.js:12`). The readiness document still
  lists it as owner-supplied. Confirm which CR applies if the Wood, Steel and Aluminium divisions have separate CRs.
- A3. Seller legal name exactly as registered with ZATCA, Arabic and English. *Held* (defaults
  `invoiceCompany.js:8-9`). Confirm.

**B. National address (not held: only a free-text "Bahara, Jeddah" line exists)**

- B1. Building number (4 digits).
- B2. Street name.
- B3. Additional street (if any).
- B4. District.
- B5. City.
- B6. Postal code (5 digits).
- B7. Additional number (4 digits).
- B8. Short Address, if known. S2 prefers it for the CSR location.

**C. EGS unit (device) fields**

- C1. Device name (common name).
- C2. Solution name.
- C3. Model or version.
- C4. Serial number. C2-C4 form `1-…|2-…|3-…`. None of the three may contain `|` or `=`.
- C5. Branch / organization unit name.
- C6. Industry or business category text.
- C7. Document types. 1100 = standard and simplified; confirm the company sells to consumers. 1000 = standard
  only.
- C8. How many EGS units (one cloud unit, or one per branch or POS).

**D. Access and decisions**

- D1. Approve where the developer-portal sandbox run executes (section 2, step 10): sandbox rows in the production
  database, or a separate non-test staging database.
- D2. Confirm that `INTEGRATION_ENCRYPTION_KEY` is set for af-accounting in Vercel Production. Name only; never
  share the value.
- D3. FATOORA portal access (taxpayer portal login). The owner signs in to the simulation portal first, generates
  one OTP and gives it to the operator at once: it is valid for 1 hour (S1). The same is needed later for
  production onboarding and for every renewal.
- D4. Cutover decision: the date native issuing replaces SmartLife's issuing. Separate written approval is needed
  for (a) setting `acc_zatca_config.production_enabled` (SQL only), (b) production onboarding, and (c) switching on
  `native_invoice_issuing_enabled`.
- D5. What happens to SmartLife's EGS unit at cutover. It stays SmartLife's until the owner revokes it in FATOORA,
  and the owner chooses when SmartLife stops issuing. Two systems must never issue the same sale.

**E. Business facts that decide section 2, step 8**

- E1. Payment methods used: cash, bank transfer, card, credit terms.
- E2. Any zero-rated, exempt, export or out-of-scope sales.
- E3. B2B customers without a VAT number.
- E4. Whether the delivery (supply) date usually differs from the invoice date.

## 4. Safety rules (apply to every step above)

1. **Never reuse SmartLife's certificate or key.** Every key is generated inside this app (`zatcaCrypto.js:174-181`,
   `zatcaStore.js:421,340`). No route imports an external key or certificate. Keep it that way: do not add a
   "paste key / upload certificate" option. SmartLife's EGS identity, counter and hash chain belong to SmartLife.
   This app's chain starts from the ZATCA seed (`v15:80-82`).
2. **Never resubmit historical invoices.** Only posted native documents can be prepared, refused both in code
   (`zatcaDocuments.js:79`) and in the database (`v22:94-107`). The archived SmartLife XML in
   `acc_source_zatca_artifacts` (v24) is read-only evidence and is never queued, signed, re-signed or sent.
3. **Never mark historical invoices cleared or reported.** Their ZATCA status is what SmartLife recorded
   (`zatca_status` in v24). It is shown verbatim and never written into `acc_zatca_submissions`, and no CLEARED or
   REPORTED value is ever invented. A missing original is shown as missing, not rebuilt
   (`docs/accounting-cutover-readiness.md:734`).
4. **No production sending before the owner's cutover approval.** The production gate is a database check plus code
   guards (`v15:42-51,160-161,192-193`; `zatcaStore.js:164-171`). Nothing in the build list changes it.
5. **OTP and secrets.** The OTP is passed to ZATCA once, never stored or logged (`zatcaStore.js:436-440`). CSID
   secrets and keys stay encrypted and are never returned to a browser (`zatcaStore.js:211-214`;
   `zatcaApi.js:109-113`).

## 5. Section 3 resolved from company records (2026-12-17)

Sources: ZATCA VAT registration certificate, Ministry of Commerce company registration certificate, CR certificate,
Jeddah Chamber membership (all in `assets/images/Certifications/`), SmartLife's own signed XML and settings, and the
stored invoice history.

| Item | Value | Source |
|---|---|---|
| A1 VAT number | 312048700900003, TIN 3120487009; not a VAT group (11th digit 0) | ZATCA certificate, SmartLife settings, signed XML |
| A2 CR number | 4031098279; unified number 7003731168 | ZATCA, MoC and Chamber certificates |
| A3 Legal name (AR) | شركة اسماعيل الفاروقي للصناعات الخشبية ذات مسؤولية محدودة شركة شخص واحد | ZATCA and MoC certificates |
| A3 Legal name (EN) | Ismail Al-Farouqi Wooden Industries Company | Jeddah Chamber certificate |
| B building / additional no. | 4974 / 9527 | MoC certificate, head office |
| B district, city, postal code | المدينة الصناعية الثالثة, جدة, 22766 | MoC certificate |
| B street name | **not on any record** | |
| C device | Alfarooque-ERP-1, solution "Alfarooque ERP", model 1.0, one cloud unit, branch: head office | our choice; no owner input needed |
| C7 document types | 1100 (standard and simplified): SmartLife issued 115 standard and 243 simplified | signed XML |
| C6 industry | Wood products manufacturing | CR activity |
| E2 tax categories | all 888 sales lines at 15%: no zero-rated, exempt or export sales | invoice history |
| E3 buyers without VAT | 374 of 545 sales invoices: support simplified invoices for them | invoice history |
| E1 payment means | chosen per invoice (cash, transfer, card, credit) | build item 8 |
| D1 sandbox run | isolated test database, never production | decided |
| D2 encryption key | `INTEGRATION_ENCRYPTION_KEY` is NOT set for af-accounting Production; secrets use the JWT_SECRET fallback. Fix in build item 6 with fallback decryption and re-encryption, never by just adding the variable | Vercel project settings (names only) |

SmartLife's signed XML used placeholders for the seller (CRN 0, building 0000, no street, Khobar 34534). Our ERP uses
the certificate values above. The address fields, CR number and VAT number are saved in Accounting settings.

Still needed from the owner: the street name of the national address (and an additional street if it has one); the
FATOORA OTP at the onboarding step; the date native issuing replaces SmartLife's.

### WW-03 seller identity verified 2026-12-20
Accounting settings and native document defaults use شركة اسماعيل الفاروقي للصناعات الخشبية ذات مسؤولية محدودة شركة شخص واحد and the Chamber English name Ismail Al-Farouqi Wooden Industries Company. VAT 312048700900003 and CR 4031098279 match the VAT certificate. Unified national number 7003731168 is distinct. Owner selected 4974 Jeddah 664 (جدة 664), 3rd Industrial City, Jeddah 22766-9527, JNIA4974. Both address proofs match, latest expired 2025-11-08. VAT certificate shows a different address (23838). Confirm portal data before onboarding. Supersedes earlier missing-street notes. No fiscal activation.

### FATOORA Simulation completed 2026-12-20
WW-03 device Alfarooque-ERP-1 (1100) was onboarded through Accounting Settings on deployment dpl_2Fd8u8o6Nki9qfm4Tv8wji3yVpua (9b19342). All six simulation compliance responses were HTTP 200, validation PASS. ICV 1–3 standard and 4–6 simplified cover invoice, credit note and debit note respectively. Stored signatures, QR contents, invoice hashes and links between consecutive documents verified. No invoice or note IDs were attached. Simulation certificate expires 2028-12-20 13:09:36 UTC. Do not regenerate its CSR. Active environment stayed sandbox. This supersedes older statements that no ZATCA calls have been made. Production onboarding and fiscal cutover remain separate.

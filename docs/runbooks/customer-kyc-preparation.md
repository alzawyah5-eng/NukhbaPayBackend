# Customer document and KYC preparation

This is an offline preparation module. It does not verify real documents, contact screening providers, approve KYC, retain customer identity data or authorize payments. Mobile UAE PASS testing and provider onboarding are deferred. The deployed staging identity POC continues to operate independently.

## Run the synthetic walkthrough

From `backend`:

```powershell
npm.cmd run customer:kyc:demo
npm.cmd run customer:kyc:test
```

The demo uses an explicit fixed simulation clock, `2026-11-30T10:00:00.000Z`, and fixtures labelled `SYNTHETIC_FIXTURE`. Its six scenarios cover identity-only evidence, a self-declared address, an expired ID, screening requiring review, evidence belonging to another customer and complete synthetic evidence. All scenarios return `kycApproved:false` and `executionEnabled:false`. Complete evidence returns `READY_FOR_COMPLIANCE_REVIEW`, never approval.

## Evidence boundary

`packages/application/src/remittance/customer-kyc-preparation.ts` defines internal document-verification and screening ports. Their methods are application contracts for future adapters, not claims about UAE PASS or any provider's HTTP API. There is no adapter, callback, upload endpoint, database migration or document-sharing request in this preparation.

The existing admin-web pending-document module now reuses the application module's empty field definitions. Missing dates and address stay null. The staging profile adapter continues to map only documented standard UAE PASS fields.

Evidence observations require an opaque server-assigned customer binding, reference, observation timestamp and expiry. Timestamps use canonical UTC ISO strings, including milliseconds. A future adapter must authenticate and validate provider evidence before constructing these observations. Browser-supplied status labels or opaque references do not prove verification. The assessor is a readiness calculator, not an authorization boundary.

| Evidence | Preparation checks | Remaining integration |
| --- | --- | --- |
| Identity | SOP2/SOP3, valid binding/reference, current observation | Bind the live verified customer to the approved evidence workflow without exposing raw Emirates IDs. |
| Consent | Same customer, explicit preparation purpose, current and not withdrawn | Implement approved consent text, purpose, withdrawal and audit process. |
| Document | Same customer, current verified provider evidence, actual date of birth, issue and expiry dates | Select an approved provider or obtain UAE PASS Data & Document Sharing onboarding contracts. |
| Address | Complete address, same customer, current verified evidence | Collect a declaration and verify it through the approved proof-of-address process. A declaration alone stays pending. |
| Screening | Same customer, current explicit clearance; review/rejected states remain blocked | Document provider, sanctions/AML coverage, risk rules, refresh requirements and review ownership. |
| Compliance | Always `NOT_IMPLEMENTED` | Approve policy and implement an authenticated, auditable compliance decision workflow. |

Document dates must be valid calendar dates with birth on/before issue, issue not in the future and expiry after issue. For this conservative POC check, a document with an expiry date on or before the simulation date is blocked. Final issuer/time-zone/expiry-day rules require approved policy. No minimum-age rule, inferred birth date, automatic address lookup or nationality-based approval policy is invented.

Missing or expired evidence stays pending. A mismatched customer binding or screening review requires review. An explicitly rejected evidence observation cannot be overridden by other complete observations. Readiness is recalculated from current evidence and does not persist as an approval.

The summary contains field names, blockers and states only. It omits dates, address values, references and customer identifiers. The module has no logging, persistence or network dependencies. Raw document and address observations remain sensitive and must stay server-side in any future integration.

## Work remaining after the deferred tests

Obtain the documented provider contract and consent flow; establish encrypted restricted evidence storage, upload validation and retention/deletion policy; authenticate provider callbacks and protect against replay; implement screening and staff review authorization; approve compliance policy and audit controls. Only then connect a real evidence workflow. Keep the payment and remittance execution gates disabled throughout this preparation.

The standard UAE PASS callback remains:

`https://staging.nukhbapay.com/kiosk-api/remittance/verify`

## Validation

On 2026-11-30, all 17 focused offline tests passed: 12 preparation tests and five UAE PASS regression tests. Application compilation and admin-web typechecking passed. The six-scenario demo completed using synthetic evidence only. These preparation changes were kept local; no AWS service, customer session, provider configuration or payment capability was changed.

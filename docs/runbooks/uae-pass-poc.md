# UAE PASS sandbox customer identity POC

## Callback confirmed before configuration

The existing adapter and kiosk HTTP router both implement:

`https://staging.nukhbapay.com/kiosk-api/remittance/verify`

`https://staging.nukhbapay.com/auth/uaepass/callback` is not implemented and must not be registered. Authorization and token exchange use the exact same existing callback. The AWS listener's `/kiosk-*/*` rule includes `/kiosk-api/remittance/verify`.

## Prepared implementation

`uae-pass-staging.ts` uses staging-only authorization, server-side Basic-authenticated token exchange and Bearer-authenticated userinfo, matching the official examples. Redirect following is disabled, responses are bounded, network operations time out, failures are generic. Standard scope: `urn:uae:digitalid:profile:general`. Published POC client ID and secret: `sandbox_stage` / `sandbox_stage`. These must never be used for production.

The isolated `uae-pass-poc.ts` handler uses a separate Secure, HttpOnly, host-only customer cookie with SameSite=Lax for the OAuth callback. It cannot create or validate Auth0 staff sessions. State and browser secrets have 256 random bits. Only hashed browser secrets are indexed; state is consumed synchronously before token exchange. Code hashes prevent reuse across sessions for ten minutes. Invalid, duplicate, cancelled or failed callbacks clear the local customer session. No tokens or profile fields enter redirects, logs, browser storage or API responses.

Only SOP2 and SOP3 profiles with an Emirates ID are eligible; SOP1, visitors without Emirates ID and unknown assurance values fail closed. The adapter maps legal name, UUID, Emirates ID and optional email, mobile and nationality. Missing optional attributes stay absent. The identity-only POC discards the retrieved profile after validation; it stores only transient verification status, never a customer record. Existing remittance encryption modules remain available for a future approved retention workflow.

Customer state expires after two minutes (including while awaiting approval), with a ten-minute hard ceiling. Polling cannot extend it. A 15-second sweep removes expired memory records. End session clears the cookie and record, then navigates the browser to documented UAE PASS logout with `/kiosk` as return URL. Browser inactivity triggers End session. With a closed/offline browser the server can expire local state but cannot force provider logout. Closing or restarting the process drops all sessions. This bounded memory implementation requires one process; do not scale across tasks without an atomic shared state store. Rolling deployments can require a new login.

Payment, quote, tracking and transfer execution requests are rejected by this POC handler, and no funding or remittance provider is attached. Successful login returns `kycApproved:false`; the kiosk displays pending document verification and no payment controls.

## Additional documents: pending

The [offline customer document and KYC preparation](customer-kyc-preparation.md) now supplies internal evidence contracts, consent and customer-binding checks, date validation, screening readiness and a synthetic walkthrough. It does not enable real document verification, KYC approval or execution. Mobile approval and provider onboarding remain deferred.

`customer-document-verification.ts` is a separate preparation module with null date of birth, ID issue date, ID expiry date and residential address. It deliberately has no upload endpoint, fabricated defaults, or automatic approval path. Address self-declaration and document evidence validation still need implementation with consent, restricted encrypted storage, retention and compliance review.

The official overview lists Data & Document Sharing for private organizations. The reviewed public index does not supply a usable document retrieval API contract for this integration. Request onboarding access, supported document types, field schema, consent flow, credentials, callbacks, cryptographic validation requirements and sandbox fixtures from UAE PASS before building an adapter. Data Processing Consent and digital signature verification are separate capabilities; neither is assumed to retrieve Emirates ID documents. No undocumented API is called.

## Enable and validate

1. Build application declarations, admin-web server and kiosk assets using the repository build pipeline. Offline tests: `node --experimental-strip-types --test scripts/test/uae-pass-poc.test.mjs` from backend.
2. Deploy the prepared staging image with CloudFormation `UaePassPoc=enabled` (sets `NUKHBAPAY_UAEPASS_POC=enabled`). Default is disabled. Both kiosk-only and staff-enabled entry points support it. The POC was enabled in staging on 2026-11-30; see the deployment verification below.
3. Use the UAE PASS staging app and a synthetic staging profile. Confirm the callback above, mobile approval, SOP1 rejection, SOP2/SOP3 acceptance, cancellation, expiry, End session and provider logout. Confirm staff Auth0 login remains independent and direct `/pay` calls return `EXECUTION_DISABLED`.
4. Keep execution disabled until missing evidence, KYC, AML and compliance approvals are implemented independently. Authentication is never remittance KYC approval.

## Official references reviewed 2026-11-30

Deployment verification on 2026-11-30, approximately 14:54 Asia/Dubai: CloudFormation `nukhbapay-staging-service` is `UPDATE_COMPLETE`, `UaePassPoc=enabled`, and ECS `staff` is running the expected image in task definition `nukhbapay-staging-staff:10`, with desired/running count one, pending count zero and rollout `COMPLETED`. Change set `uaepass-poc-20261130-build9` modified only the task definition and service task binding; existing catalogue-job configuration, database settings, IAM and networking were preserved. All five live smoke-check groups passed: identity-only configuration, exact authorization callback and secure customer cookie, pending KYC/cross-origin rejection/disabled execution, callback cancellation and logout cleanup, and kiosk/management/health availability with staff API authentication enforced. The smoke client initially used Node fetch for a browser-navigation callback; Node's forced `Sec-Fetch-Mode: cors` correctly triggered a 403. Using HTTPS directly with browser-accurate navigation headers passed. This was a smoke-client correction, not a deployed server change. No real customer login or successful mobile approval was performed. Missing document fields, Data & Document Sharing onboarding, and complete remittance KYC remain pending.

Deployment preparation on 2026-11-30: AWS access was verified in account `796837507809`, region `eu-north-1`. The reviewed source archive SHA-256 is `57e724bb19ec90bbf3b8d91755012714e68a92dd70974a8f47963b066b2629d9`. Existing CodeBuild project `nukhbapay-staging`, build 9 (`2f00438b-8b67-4374-98f0-a46516c6dacc`), successfully published image `sha256:cce258d0e626e51f8e51e85310502ee03813d107c744058d85514527e50cf66f`. The source was uploaded under the private build bucket's `source/uaepass-poc-57e724bb19ec90bb.zip` key. No service change was applied at that point: another CloudFormation update was already enabling catalogue jobs. Refresh the live template and preserve that configuration before creating the POC change set. The live-check script is `scripts/test/uae-pass-staging-smoke.mjs`; it uses synthetic OAuth attempts only and must be run after deployment.

Initial offline validation results: five UAE PASS offline tests passed; two AWS staging portal tests passed; all 23 TLS/staff portal regression tests passed using `node scripts/test/run-staff-synthetic-tests.mjs --tls-only`, which creates and removes its own synthetic certificates. Direct portal execution initially lacked the required TLS fixture configuration; the repository runner resolved that prerequisite. Application and server TypeScript compilation, frontend typecheck, startup script syntax checks and `git diff --check` passed. The kiosk production build passed using `node node_modules/vite/bin/vite.js build --mode kiosk --configLoader native` after the default config bundler encountered sandbox filesystem restrictions. The build reports a large existing bundle warning. Deployment and live checks were completed subsequently as recorded above.

- https://docs.uaepass.ae/quick-start-guide-uae-pass-staging-environment/testing-credentials-for-poc
- https://docs.uaepass.ae/feature-guides/authentication/web-application/1.-obtaining-the-oauth2-access-code
- https://docs.uaepass.ae/feature-guides/authentication/web-application/2.-obtaining-the-access-token
- https://docs.uaepass.ae/feature-guides/authentication/web-application/3.-obtaining-authenticated-user-information-from-the-access-token
- https://docs.uaepass.ae/feature-guides/authentication/web-application/4.-web-single-sign-on-sso-and-logout-user-session-from-uae-pass
- https://docs.uaepass.ae/quick-start-guide-uae-pass-staging-environment/user-account-types
- https://docs.uaepass.ae/ and https://docs.uaepass.ae/llms.txt

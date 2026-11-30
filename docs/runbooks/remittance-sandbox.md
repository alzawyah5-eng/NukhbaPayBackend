# Remittance sandbox

The kiosk verifies UAE PASS before opening a transfer account. A short-lived
server session binds callback state to the browser. A verified Emirates ID
resolves to the same tenant account on later sign-ins. The UAE PASS adapter
accepts staging profiles with SOP2 or SOP3 and a verified Emirates ID number.
The local synthetic launcher uses a test identity and simulates funding and
payout. [UAE PASS profile attributes](https://docs.uaepass.ae/resources/attributes-list)

## PostgreSQL and local launch

The [additive sandbox migration](../../packages/database/pending-migrations/remittance-sandbox.sql)
has its own database and migration history. The Windows installer uses the
registered PostgreSQL 18 service at `127.0.0.1:5432`. The integration test uses the
same installer against a disposable PostgreSQL 18 instance.

1. Run `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File scripts/setup-remittance-postgres.ps1`
   from `backend` in a private terminal. Enter the local `postgres` password at
   the hidden prompt. The installer creates `nukhbapay_remittance_sandbox`, applies
   migration 1 and verifies the restricted `nukhbapay_remittance_runtime` login.
   It records the version, source checksum and applied timestamp in
   `nukhbapay_remittance.schema_migrations`. A repeat verifies the recorded
   migration and runtime. The credential profile at `.local/remittance-postgres.clixml`
   holds the runtime password encrypted for the current Windows user. The
   separate `.local/remittance-postgres-result.json` receipt contains verification
   metadata. In pgAdmin, refresh Databases and expand `nukhbapay_remittance_sandbox`,
   Schemas, `nukhbapay_remittance`, then Tables.
2. In a transaction with nukhabapay.tenant_id set to the test tenant, seed
   nukhbapay_remittance.staff_access as owner. A row enables transfer and policy
   viewing. Assign propose_pricing to the author and approve_pricing to a
   separate reviewer. Staff sign in with the existing Auth0 test application.
3. Run pnpm staff:build and pnpm db:build from backend and npm run build:kiosk
   from frontend. The sandbox launcher serves both from localhost.
4. Set the remittance sandbox variables from .env.example in the private
   launcher process. Load the PostgreSQL login and separate 32-byte keys from the
   approved secret store. Use the [synthetic corridor config](../../config/remittance-sandbox.example.json).
   Run node scripts/start-remittance-sandbox.mjs from backend, then open
   https://localhost:3001/kiosk or the localhost staff portal.
5. Propose a policy for the configured corridor in management and have the
   reviewer approve it. The kiosk can request a mock quote, choose Cash, Card
   or QR and check status. Use synthetic recipient details. Mock payment
   confirmations are process-local.

## Pricing and transfer controls

Remittance pricing uses a supplier rate in destination units per AED
and an approved fixed spread, percentage spread or amount tier. It calculates
the customer rate and payout, adds the fee and estimates AED profit. Exact
arithmetic uses a 12-place rate and half-up settlement rounding to two
decimal places. The saved quote includes the approval revision, rates and
gross profit. Its supplier confirmation must agree with the quoted payout.

The catalogue calculator uses an exact Layer 1 customer-price conversion as
the acquisition basis under an approved catalogue policy. It supports fixed
AED markup, basis points and amount tiers. A catalogue integration still needs
a mapping from policy scope to provider offers. Face-value conversions and
missing prices are ineligible.

Payment status from separate cash, card and QR adapters must match the
durable transfer ID, amount and currency. A unique funding reference and a
locked transfer row admit one payout submission. Uncertain results remain
pending until status establishes the outcome. Late or inconsistent payments
enter review. Identity data is encrypted. Staff transfer responses omit ID
and bank account details. State changes create append-only audit entries.
The optional Finxplor evidence sink passes exact response bodies to the
server vault for encryption before recording them in PostgreSQL. The runtime
can insert this evidence. It has no permission to read the ciphertext table.
Bind transport retention to the approved scope and retention schedule before
enabling it for real data.

## Finxplor contract coverage

| Vendor operation | Current usage |
| --- | --- |
| POST /api/v1/transfers/quote | Sandbox quote with exact numeric wire amounts |
| GET /api/v1/transfers/payout-routes | Sandbox payout route discovery |
| GET /api/v1/transfers/:transactionId | Validated status projection with a matching provider ID |
| GET /api/v1/transfers | Validated pagination and count projection. The sample omits the list-item schema |
| POST /api/v1/transfers | Request preparation and mock validation. The vendor operation executes immediately |

The quote and create contracts omit a shared quote ID, rate lock and exact
payout override. INR route discovery succeeded. The AED-to-INR sandbox quote
returned HTTP 400 with BUS_014. Obtain Finxplor's explanation and a successful
approved quote to qualify the corridor.

Before enabling execution, confirm account entitlement and licensed corridor
coverage, wallet currency and funding, fees and rate locking, payout control,
status definitions, idempotency recovery after a timeout, refunds,
cancellation, reconciliation and webhook or polling rules. Confirm data
retention and the approved sources for sender date of birth, address and
ID issue and expiry dates and the required beneficiary fields. Approve the
identity and payment integrations with the remittance partner before collecting
live data. [UAE PASS profile attributes](https://docs.uaepass.ae/resources/attributes-list) · [CBUAE identification and verification](https://rulebook.centralbank.ae/en/rulebook/221-customer-identification-and-verification)

The AWS staging launch path currently leaves the remittance port unset. The
sandbox reader has no network Create Transfer operation. Live rollout requires
a separate authorized release.

## Implementation files

| Area | Files |
| --- | --- |
| Pricing and application | packages/domain/src/transfer-pricing.ts, packages/application/src/remittance/contracts.ts and service.ts, application index |
| PostgreSQL | packages/database/pending-migrations/remittance-sandbox.sql, packages/database/src/remittance-store.ts, database index |
| Providers | packages/provider-adapters/src/finxplor-remittance.ts and catalogue-http.ts, adapter index, apps/admin-web/src/uae-pass-staging.ts |
| HTTP and local startup | apps/admin-web/src/remittance-http.ts, portal.ts and browser-assets.ts, scripts/start-staff-auth0-test.mjs and start-remittance-sandbox.mjs |
| Management | RemittancePage.tsx and RemittancePricingPanel.tsx, PlatformApp.tsx and session.ts in frontend/src and apps/admin-web/client/src |
| Kiosk | frontend/src/kiosk/RemittanceFlow.tsx, Kiosk.tsx and kiosk.css |
| Configuration | .env.example and config/remittance-sandbox.example.json |
| Tests | scripts/test/remittance-sandbox.mjs, packages/provider-adapters/test/finxplor-remittance.test.ts and apps/admin-web/test/aws-staging-portal.spec.ts |

## Verification

The remittance integration test ran the additive schema on disposable
PostgreSQL 18. It covered UAE PASS fixture acceptance, replay rejection,
account reuse, encrypted identity and provider evidence, tenant isolation,
separate pricing approval, all three mock payment methods, concurrent payout
claims, status recovery, late payment review and append-only audit permissions.
The rate and catalogue price fixtures exercise tier boundaries, exact decimal
inputs and settlement rounding.

The mocked Finxplor tests exercise numeric request encoding, provider
projections, inconsistent pagination rejection and the create payload.
The authenticated localhost portal tests and the staging disabled-state
test cover the existing staff boundary. The only external remittance calls
were the sandbox payout-route and quote checks above.

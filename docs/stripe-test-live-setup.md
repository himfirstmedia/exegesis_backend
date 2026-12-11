# Stripe sandbox → live setup

## Accounts verified in the dashboard

- Live: `acct_1UlA7IFRBdnSjZsP` (`exegesisproject.org`).
- Its sandbox: `acct_1Ul5AjJukNyMCYbp` (`New business`).
- Previously tested sandbox: `acct_1Tp7RYIIs4gajCgJ`.
  Its objects and keys do **not** belong to the new sandbox.

At the initial audit, both new catalogs were empty and the live account had no
webhook destinations. The backend `.env` still authenticated to the old sandbox.
The backend now uses the replacement sandbox key. Dashboard changes do not
switch the backend to live billing.

## Catalog

| Product | Monthly | Annual |
| --- | ---: | ---: |
| Individual (owner only; no additional seats) | $10.00 | $102.00 |
| Family (owner included, 5 total) | $29.00 | $295.80 |
| Group (owner included, 50 total) | $59.00 | $601.80 |
| Family additional member | $4.99 | $50.90 |
| Group additional member | $2.99 | $30.50 |

All amounts USD, recurring licensed pricing. Annual includes the approved 15%
discount, rounded once per base or additional-seat price.

Only the five products above may be provisioned. Do **not** copy retired
Legacy Sower or Covenant Sower products/prices from the old account.
The setup script iterates `STUDY_PLANS` only, not the legacy catalog. Historical
legacy IDs remain readable in application code solely for old billing history;
that does not recreate them or permit new checkout.

## Provision and validate sandbox first

Set `STRIPE_SECRET_KEY` securely in the ignored backend `.env` to the **new**
sandbox key. Do not paste credentials into chat or checked-in files.

```bash
node --env-file=.env scripts/setup-study-plans.mjs acct_1Ul5AjJukNyMCYbp --both --mode-env --write-env
```

The script verifies the key's account before writing to Stripe, reuses lookup
keys, and provisions five products with ten monthly/annual prices. It does not
change customers, subscriptions or existing prices. Generated mappings use
`STRIPE_TEST_*`.

Configure a sandbox webhook for a sandbox-mode backend's `/webhooks/stripe` URL,
with the event types handled in `src/modules/subscriptions/webhook.js`. Store
its signing secret as `STRIPE_TEST_WEBHOOK_SECRET`. For local development use
a Stripe CLI listener and its own signing secret, not a dashboard endpoint's
secret. Configure and validate the customer portal in sandbox too.

Use a disposable test database and customers to check all three monthly/annual
checkouts, additional seats, successful/failed payment, webhook replay, renewal,
expiry/cancellation, inherited access and billing-portal return.
The integration script requires an exact account argument and a disposable
localhost `E2E_DATABASE_URL`:

```bash
node scripts/verify-annual-stripe-test.mjs --run --account=acct_1Ul5AjJukNyMCYbp
```

It verifies all six base/add-on Checkout combinations, then an annual Family
test payment, signed webhook replay, seats, membership and cancellation.
Renewal, failed payment and real webhook delivery still need separate acceptance.

## Live catalog

The live catalog was provisioned in the Dashboard after sandbox validation.
The script can reuse the existing catalog by its lookup keys.

With the matching live key in the command environment:

```bash
node --env-file=.env --env-file=.secrets/stripe-live.env scripts/setup-study-plans.mjs acct_1UlA7IFRBdnSjZsP --both --mode-env --write-env --allow-live
```

The temporary ignored `.secrets/stripe-live.env` should contain
`STRIPE_SECRET_KEY=<the live account key>`. This provisions live objects while
leaving the active sandbox secret in `.env` unchanged. Do not store a second
permanent `STRIPE_LIVE_SECRET_KEY` or paste the key into chat.

Live writes require the explicit flag and exact account match. This creates
catalog objects only, not payments or subscriptions. Configure the live webhook
separately and store `STRIPE_LIVE_WEBHOOK_SECRET`. Configure live customer portal
features; do not enable pause or arbitrary quantity changes without checking
their entitlement semantics.

## Switching

Once both full mapping blocks and webhook secrets exist, changing
`STRIPE_SECRET_KEY` and **restarting the backend** selects the correct
`STRIPE_TEST_*` or `STRIPE_LIVE_*` prices and signing secret automatically.
Missing or blank settings for the active mode fail closed once that setting
has a scoped entry. Settings with only a legacy unscoped entry remain compatible.
Stripe webhook events must also match the active mode before they can update
subscriptions.

Signed webhooks apply billing changes as they arrive. Every five minutes the
backend also reads the active Stripe account's events from the previous 24
hours and applies missed Checkout, renewal, plan-change and cancellation
events after a two-minute delivery grace period. The webhook and scheduler
commit the receipt, entitlement changes and billing history together, so a
delivered event isn't applied twice and failed attempts can be retried. Set
`STRIPE_RECONCILIATION_ENABLED=false` to stop the scheduled sweep in an
environment that should not update subscriptions. The admin list is read-only.

This switches billing configuration, not customer/subscription data. Keep
sandbox and production databases/deployments separate: Stripe customer and
subscription IDs cannot move between accounts or modes. Never migrate existing
subscribers by replacing an API key. Do not charge a real card to validate the
live setup without explicit authorization.

## Latest execution status

The replacement backend key was verified against sandbox
`acct_1Ul5AjJukNyMCYbp`. Sandbox provisioning and integration now pass:

- Exactly five approved active products and ten verified monthly/annual prices.
  Descriptions cover included members, additional-seat rates and annual savings.
  No Legacy Sower or Covenant Sower products were created.
- All six plan/cadence combinations returned valid sandbox Checkout sessions;
  Family/Group included two matching-period additional seats at exact prices.
- An actual sandbox annual Family payment activated the correct tier and seven
  seats; signed webhook replay was idempotent; inherited membership and prorated
  seat addition passed; scheduled cancellation retained access; final
  cancellation revoked owner/member access.
- The default sandbox customer portal is active
  (`bpc_1UlO5sJukNyMCYbpmv7xnTlw`), and the app's portal-session handler returned
  a Stripe-hosted management URL. Period-end cancellation, invoice history,
  payment-method and contact updates are enabled. Pause and arbitrary plan/
  quantity changes are disabled to avoid unvalidated entitlement changes.
- Disposable test customers/subscriptions/Checkout sessions and database users
  were cleaned up.
- 81 focused backend tests passed. The ignored `.env` Stripe variables are
  grouped into one block; 15 obsolete old-account/retired variables were removed
  without changing unrelated settings. `.env.example` matches the grouped form.
- Sandbox integration used signed events delivered directly to the handler.
  The Stripe CLI listener's signing secret is stored in the ignored
  `backend/.env` as `STRIPE_TEST_WEBHOOK_SECRET`. Delivery through the
  listener remains unverified.
- The sandbox Dashboard destination `we_1UlRQ7JukNyMCYbpKhFrqNlF` points to
  `https://exegesisbackend-production.up.railway.app/webhooks/stripe` and
  subscribes to the same four events as the live destination. Enable it only
  when that backend is running with the matching sandbox API key and the
  Dashboard destination's signing secret as `STRIPE_TEST_WEBHOOK_SECRET`.
  The ignored `backend/.secrets/stripe-test-webhook.env` holds that secret
  separately from the local Stripe CLI listener's secret.

### Live account

- Exactly five approved products and ten recurring prices were verified in the
  Dashboard, including all lookup keys and billing periods. The ten live price
  IDs are in the ignored `backend/.env`; its active key still uses the sandbox.
- The default customer portal allows period-end cancellation, invoice access,
  and payment-method and contact updates. Pause, plan switching and quantity
  changes are disabled.
- The disabled destination `we_1UlPqHFRBdnSjZsP2rBFwLFz` points to
  `https://exegesisbackend-production.up.railway.app/webhooks/stripe` and uses
  snapshot payloads for `checkout.session.completed`,
  `customer.subscription.updated`, `customer.subscription.deleted`, and
  `invoice.payment_succeeded`. Its signing secret is stored in the ignored
  `backend/.env` as `STRIPE_LIVE_WEBHOOK_SECRET`.
- Before enabling the destination, deploy the mode-aware backend with the correct
  live API key, live price IDs, and the destination's `STRIPE_LIVE_WEBHOOK_SECRET`.
  Verify signed delivery and the live portal return. Live checkout, renewals,
  and failed payments have not been exercised. No existing subscriptions were
  changed, and no live charges were made.

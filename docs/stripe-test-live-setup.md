# Stripe sandbox → live setup

## Accounts verified in the dashboard

- Live: `acct_1UlA7IFRBdnSjZsP` (`exegesisproject.org`).
- Its sandbox: `acct_1Ul5AjJukNyMCYbp` (`New business`).
- Previously tested sandbox: `acct_1Tp7RYIIs4gajCgJ`.
  Its objects and keys do **not** belong to the new sandbox.

At the initial audit, both new catalogs were empty and the live account had no
webhook destinations. The backend `.env` still authenticated to the old sandbox.
Dashboard access does not change the backend API key. New-account integration
remains blocked until the matching sandbox key is configured securely.

## Catalog

| Product | Monthly | Annual |
| --- | ---: | ---: |
| Individual | $10.00 | $102.00 |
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

Configure a sandbox webhook for the deployed backend's `/webhooks/stripe` URL,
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

## Live catalog (only after sandbox passes)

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
Explicitly blank scoped values fail closed; unscoped legacy settings remain
compatible when scoped settings are absent.

This switches billing configuration, not customer/subscription data. Keep
sandbox and production databases/deployments separate: Stripe customer and
subscription IDs cannot move between accounts or modes. Never migrate existing
subscribers by replacing an API key. Do not charge a real card to validate the
live setup without explicit authorization.

## Latest execution status

The replacement backend key was verified against sandbox
`acct_1Ul5AjJukNyMCYbp`. Sandbox provisioning and integration now pass:

- Exactly five approved active products and ten verified monthly/annual prices.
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
- No new-account webhook destination has been deployed/enabled. The old signing
  secret was removed rather than reused; mode-specific webhook secrets remain
  blank until real endpoints/listeners are configured. Integration tests used
  signed events delivered directly to the handler, not a deployed webhook.
- Live prices and live signing secret remain blank and fail closed. The
  sandbox key cannot provision the live account; the matching live key is
  required for the live catalog and portal setup. No live charges were made.

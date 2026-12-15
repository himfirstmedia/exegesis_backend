# Stripe webhook recovery and environment rollout

Incident: December 11–15, 2026. Stripe warned that sandbox delivery would stop
December 20 at 11:19:05 UTC. See [catalog and setup](stripe-test-live-setup.md).

## Phase 1 — Restore sandbox delivery

- [x] Confirm destination `we_1UlRQ7JukNyMCYbpKhFrqNlF` sends to
  `https://exegesisbackend-production.up.railway.app/webhooks/stripe`.
  Workbench showed 39 failed attempts out of 39; inspected response:
  HTTP 400 `Invalid signature`. Attempts can include retries.
- [x] Verify the Railway service named production actually uses a **test**
  key for `acct_1Ul5AjJukNyMCYbp`. The live destination is disabled.
- [x] Compare secrets without printing values. `STRIPE_TEST_WEBHOOK_SECRET`
  matches the local CLI listener, not the Dashboard destination.
- [x] Replaced only `STRIPE_TEST_WEBHOOK_SECRET` and verified readback.
  Railway successfully rolled out the same commit `3894ba3e`. Health and
  study plans returned HTTP 200; all six checkout options were available.
- [x] Verified the canceled sandbox subscription and resent failed event
  `evt_1UlSV9JukNyMCYbpeIiGie17` from Workbench. Stripe marked the delivery
  **Delivered / Recovered** on December 15 at 06:44:42 UTC. HTTP 200 with
  `received: true, duplicate: true` confirmed an existing receipt and no
  repeated cancellation. An unsigned request still returned HTTP 400.
- [ ] Verify subsequent deliveries. Historical failures remain in the graph;
  assess new attempts by timestamp. If rollout fails, restore the previous
  configuration and investigate logs. Never bypass signature verification.

## Phase 2 — Isolate environments

Provision Railway staging with separate PostgreSQL, Redis, test credentials,
prices and return URLs. Point sandbox delivery to staging with its matching
secret. Verify staging before cutting over. Inventory existing test and live
customer IDs and entitlements before enabling live billing. Production uses
only the live account and its own destination. Never select mode per request.

## Phase 3 — Backend reliability

### Failed renewals — implemented locally, pending rollout

1. Deploy migration `20261215000000_failed_renewal` and the backend together
   (`npm start` applies migrations and generates Prisma). Default
   `STRIPE_RENEWAL_GRACE_HOURS=72`; use an integer from 0 to 720.
2. After the new handler is running, add `invoice.payment_failed` to the
   existing sandbox destination while retaining its four existing events.
   The previous handler would acknowledge the event without processing it.
   Repeat for live only at live cutover. Keep Stripe retry settings in Billing.
3. For an existing paid sandbox subscription, use a Stripe test clock and
   a failing renewal payment method. Confirm a signed 2xx delivery, one
   `payment_failed` history entry and one queued email to the verified owner.
   Check the mail worker's delivery result. Verify the owner sees the billing
   notice on mobile and web; members retain their existing seats during grace.
4. Grace starts at invoice finalization (creation if unavailable). Replaying
   the same invoice must not extend it or enqueue another email. Initial
   checkout and seat prorations do not qualify. `unpaid` or cancellation
   ends access early. After expiry check access gates for owner and members;
   the owner should still be able to open Manage billing.
5. Pay the overdue invoice. Verify the signed success event, restored Stripe
   period end and seats, cleared notice and no second subscription. Replay
   the older failure and verify it does not reopen the incident.

Validate expected environment, API account, mode, signing configuration,
ten prices, currencies, intervals and portal URLs. Disable checkout on invalid
configuration while keeping unrelated features available. Keep raw-body
verification, transactional receipts and subscription locks. Test duplicates,
out-of-order events, failed renewals and delayed payment methods before
subscribing to more event types. Add failure alerts, durable reconciliation
checkpoints and date-range recovery beyond the current 24-hour window.

## Phase 4 — Mobile

Select local, QA and release APIs at build time. Test Android and iOS deep
links, cancellation, interrupted checkout, localized feedback, session
refresh and portal returns. Confirm access from server state after redirect.

## Phase 5 — Web

Check preview and production `VITE_API_URL` and same-origin proxy routing,
return URLs, annual/monthly pricing, reloads, invitation links, portal
management and synchronization with mobile in each environment.

## Phase 6 — Audit and recover

List affected sandbox events since December 11, deduplicate by event ID,
compare receipts and actual entitlements, then recover missing events in
order against the correct sandbox data. Verify current status, period end,
seat counts and inherited access. Do not restore deleted test fixtures.

## Release criteria

Run backend, app and web subscription suites (initial baseline: 80, 55 and
30 passing). In staging exercise Individual, Family and Group monthly and
annual checkout, extra seats, invitations, declines, authentication, renewal,
cancellation, reactivation, expiration, refunds, outage recovery and duplicate
delivery. Verify a real Dashboard delivery separately from local signed tests.
Confirm test operations cannot change live access. A push to backend `main`
automatically deploys production. Verify live configuration and signed delivery
separately; a sandbox pass does not establish live readiness.

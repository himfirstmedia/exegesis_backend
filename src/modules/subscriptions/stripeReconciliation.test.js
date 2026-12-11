jest.mock("node-cron", () => ({ schedule: jest.fn() }));
jest.mock("../../services/cacheService.js", () => ({ cache: { acquireLock: jest.fn() } }));
jest.mock("../../config/db.js", () => ({ prisma: { stripeWebhookReceipt: { findMany: jest.fn() } } }));
jest.mock("./webhook.js", () => ({
  STRIPE_SUBSCRIPTION_EVENTS: [
    "checkout.session.completed",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "invoice.payment_succeeded",
  ],
  applyStripeSubscriptionEvent: jest.fn(),
}));

const { prisma } = require("../../config/db.js");
const { applyStripeSubscriptionEvent } = require("./webhook.js");
const { reconcileStripeSubscriptions } = require("./stripeReconciliation.js");

it("replays only missed events in the configured mode and continues after a failure", async () => {
  const checkout = { id: "evt_checkout", type: "checkout.session.completed", livemode: false, created: 100 };
  const renewal = { id: "evt_renewal", type: "invoice.payment_succeeded", livemode: false, created: 200 };
  const cancellation = { id: "evt_cancelled", type: "customer.subscription.deleted", livemode: false, created: 300 };
  const stripe = { events: { list: jest.fn(async function* () {
    yield cancellation;
    yield renewal;
    yield checkout;
    yield { ...checkout, id: "evt_live", livemode: true };
    yield { ...checkout, id: "evt_delivered" };
  }) } };
  prisma.stripeWebhookReceipt.findMany.mockResolvedValue([{ id: "evt_delivered" }]);
  applyStripeSubscriptionEvent.mockRejectedValueOnce(new Error("database unavailable"));
  const log = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    const now = Date.UTC(2026, 11, 11);
    await reconcileStripeSubscriptions(stripe, "TEST", now);
    expect(stripe.events.list).toHaveBeenCalledWith(expect.objectContaining({
      created: { gte: now / 1000 - 120 - 86400, lte: now / 1000 - 120 },
    }));
    expect(applyStripeSubscriptionEvent.mock.calls).toEqual(
      [checkout, renewal, cancellation].map(event => [event, { reconcile: true }]),
    );
  } finally {
    log.mockRestore();
  }
});

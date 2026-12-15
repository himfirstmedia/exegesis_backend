const mockConstructEvent = jest.fn();

jest.mock("stripe", () => {
  const stripe = jest.fn(() => ({ webhooks: { constructEvent: mockConstructEvent } }));
  stripe.__esModule = true;
  stripe.default = stripe;
  return stripe;
});

const mockReceiptCreate = jest.fn();

jest.mock("../../config/db.js", () => ({
  prisma: {
    $transaction: jest.fn(callback => callback(require("../../config/db.js").prisma)),
    $executeRaw: jest.fn(),
    stripeWebhookReceipt: {
      createMany: mockReceiptCreate,
    },
    subscriptionEvent: {
      create: jest.fn(),
      findFirst: jest.fn(),
    },
    systemUser: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    subscriptionTier: { findFirst: jest.fn(), findMany: jest.fn() },
  },
}));

const { handleStripeWebhook } = require("./webhook.js");

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      res.statusCode = code;
      return res;
    },
    json(payload) {
      res.body = payload;
      return res;
    },
  };
  return res;
};

const makeEvent = (overrides = {}) => ({
  id: "evt_123",
  type: "customer.subscription.deleted",
  livemode: false,
  data: { object: { id: "sub_1", customer: "cus_1" } },
  ...overrides,
});

describe("Stripe webhook idempotency", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    require("../../config/db.js").prisma.systemUser.findUnique.mockReset();
    process.env.STRIPE_SECRET_KEY = "sk_test_dummy";
    mockConstructEvent.mockReturnValue(makeEvent());
    mockReceiptCreate.mockResolvedValue({ count: 1 });
  });

  it("claims the event before processing it", async () => {
    const res = makeRes();
    await handleStripeWebhook(
      { headers: { "stripe-signature": "sig" }, body: "raw" },
      res,
    );

    expect(mockReceiptCreate).toHaveBeenCalledWith({
      data: [{ id: "evt_123", eventType: "customer.subscription.deleted" }],
      skipDuplicates: true,
    });
  });

  it.each([
    ["sk_test_dummy", true],
    ["sk_live_dummy", false],
  ])("rejects events from the opposite mode before claiming them (%s)", async (key, livemode) => {
    process.env.STRIPE_SECRET_KEY = key;
    mockConstructEvent.mockReturnValue(makeEvent({ livemode }));
    const res = makeRes();
    await handleStripeWebhook({ headers: { "stripe-signature": "sig" }, body: "raw" }, res);

    expect(res.statusCode).toBe(400);
    expect(mockReceiptCreate).not.toHaveBeenCalled();
  });

  it("skips a duplicate delivery instead of applying it twice", async () => {
    const { prisma } = require("../../config/db.js");
    mockReceiptCreate.mockResolvedValue({ count: 0 });

    const res = makeRes();
    await handleStripeWebhook(
      { headers: { "stripe-signature": "sig" }, body: "raw" },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ received: true, duplicate: true });
    // The event must not be processed a second time.
    expect(prisma.systemUser.findUnique).not.toHaveBeenCalled();
  });

  it("rejects the whole transaction when processing fails so Stripe can retry", async () => {
    const { prisma } = require("../../config/db.js");
    prisma.systemUser.findUnique.mockRejectedValue(new Error("database down"));

    const res = makeRes();
    await handleStripeWebhook(
      { headers: { "stripe-signature": "sig" }, body: "raw" },
      res,
    );

    expect(res.statusCode).toBe(500);
    await expect(prisma.$transaction.mock.results[0].value).rejects.toThrow("database down");
  });

  it("commits the receipt with the subscription changes", async () => {
    const { prisma } = require("../../config/db.js");
    prisma.systemUser.findUnique.mockResolvedValue({
      id: "user_1", stripeSubscriptionId: "sub_1", subscriptionTier: "family_monthly",
    });

    const res = makeRes();
    await handleStripeWebhook(
      { headers: { "stripe-signature": "sig" }, body: "raw" },
      res,
    );

    expect(res.statusCode).toBe(200);
    expect(prisma.systemUser.update).toHaveBeenCalledWith(expect.objectContaining({
      data: { subscriptionTier: "free", stripeSubscriptionId: null, failedRenewalInvoiceId: null, accessExpiresAt: null, subscriptionSeatLimit: 0 },
    }));
    expect(prisma.subscriptionEvent.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ eventType: "cancelled", stripeEventId: "evt_123" }),
    }));
  });

  it("does not revoke access when Stripe reports deletion of an unlinked subscription", async () => {
    const { prisma } = require("../../config/db.js");
    prisma.systemUser.findUnique.mockResolvedValue(null);
    const res = makeRes();
    await handleStripeWebhook({ headers: { "stripe-signature": "sig" }, body: "raw" }, res);

    expect(res.body).toEqual({ received: true });
    expect(prisma.systemUser.findUnique).toHaveBeenCalledWith({ where: { stripeSubscriptionId: "sub_1" } });
    expect(prisma.systemUser.findFirst).not.toHaveBeenCalled();
    expect(prisma.systemUser.update).not.toHaveBeenCalled();
  });
});

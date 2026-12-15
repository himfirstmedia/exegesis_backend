/**
 * Regression tests for getSubscriptionStatus.
 *
 * Bug fixed: the Stripe-reconciliation Promise.race used to send its own
 * res.json ("No subscription found") from inside the race, then the outer
 * flow sent a second response — ERR_HTTP_HEADERS_SENT. The reconciliation
 * must only mutate state; the outer flow sends exactly one response.
 */
import {
  changeAdditionalMembers,
  createCheckoutSession,
  getSubscriptionStatus,
  listTiers,
  listStudyPlans,
} from "./controller.js";

// Mock the Stripe client and Prisma BEFORE the controller module loads
// (jest hoists these above the static import).
jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    customers: { list: jest.fn(), retrieve: jest.fn() },
    subscriptions: {
      list: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
    },
    checkout: { sessions: { create: jest.fn() } },
    prices: { retrieve: jest.fn() },
  })),
);

jest.mock("../../config/db.js", () => ({
  prisma: {
    systemUser: {
      findUnique: jest.fn(),
      update: jest.fn(),
      count: jest.fn().mockResolvedValue(0),
    },
    subscriptionTier: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      findMany: jest.fn(),
    },
    subscriptionSeat: { findUnique: jest.fn().mockResolvedValue(null) },
  },
}));

jest.mock("../../utils/translator.js", () => ({
  normalizeLanguage: jest.fn((lang, fallback = "en") =>
    typeof lang === "string" && lang.trim() ? lang.trim() : fallback,
  ),
  translateMany: jest.fn(),
}));

const makeRes = () => {
  const res = {
    statusCode: 200,
    status: jest.fn().mockImplementation(function (code) {
      this.statusCode = code;
      return this;
    }),
    json: jest.fn().mockImplementation(function (body) {
      this.body = body;
      this.headersSent = true;
      return this;
    }),
    headersSent: false,
  };
  return res;
};

const getPrisma = () => {
  // The controller's prisma import is the mocked module — grab its fns.
  return require("../../config/db.js").prisma;
};

// The controller constructs the Stripe client once at module load. Capture
// that instance eagerly so clearAllMocks() (which wipes mock.results) cannot
// throw away the only reference to it.
const stripeInstance = require("stripe").mock.results[0].value;

const getStripeInstance = () => stripeInstance;

// The Stripe/Prisma mocks are module-level singletons, so call history would
// otherwise leak between tests (e.g. checkout.sessions.create from one test
// making the "not called" assertions in another fail). clearAllMocks resets
// calls but keeps the per-test resolved implementations.
beforeEach(() => {
  jest.clearAllMocks();
  stripeInstance.subscriptions.retrieve.mockReset();
  stripeInstance.prices.retrieve.mockImplementation(async id => ({
    id, active: true, currency: 'usd',
    unit_amount: String(id).includes('covenant') ? 777 : 333,
    recurring: { interval: 'month', interval_count: 1 },
  }));
});

test('checkout refuses unknown billing intervals before any Stripe call', async () => {
  const res = makeRes();
  await createCheckoutSession({ user: { id: 'u' }, body: { tier: 'legacy_sower', interval: 'week' } }, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(stripeInstance.checkout.sessions.create).not.toHaveBeenCalled();
});

describe('seat change billing', () => {
  const owner = { subscriptionTier: 'family_monthly', accountStatus: 'active', stripeSubscriptionId: 'sub_family', stripeCustomerId: 'cus_family' };
  const prices = {
    price_family: { id: 'price_family', unit_amount: 2900 },
    price_seat: { id: 'price_seat', unit_amount: 499 },
  };
  const subscription = {
    id: 'sub_family', status: 'active', customer: 'cus_family', metadata: { userId: 'u' },
    items: { data: [{ id: 'base', price: prices.price_family }, { id: 'extra', price: prices.price_seat, quantity: 1 }] },
  };
  const invoiceUrl = 'https://invoice.stripe.com/test';
  let previousPrice;

  beforeEach(() => {
    previousPrice = process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID;
    process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID = 'price_seat';
    const prisma = getPrisma();
    prisma.$transaction = jest.fn(callback => callback(prisma));
    prisma.$queryRaw = jest.fn();
    prisma.subscriptionSeat.count = jest.fn().mockResolvedValue(0);
    prisma.systemUser.findUnique.mockResolvedValue(owner);
    prisma.subscriptionTier.findUnique.mockResolvedValue({ stripePriceId: 'price_family' });
    stripeInstance.prices.retrieve.mockImplementation(async id => ({
      ...prices[id], active: true, currency: 'usd', product: { active: true },
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    }));
  });

  afterEach(() => {
    if (previousPrice === undefined) delete process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID;
    else process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID = previousPrice;
  });

  test('invoices added seats immediately and leaves the seat limit alone if payment is pending', async () => {
    stripeInstance.subscriptions.retrieve.mockResolvedValue(subscription);
    stripeInstance.subscriptions.update.mockResolvedValue({
      pending_update: {}, latest_invoice: { hosted_invoice_url: invoiceUrl },
    });
    const res = makeRes();
    await changeAdditionalMembers({ user: { id: 'u' }, body: { extraMembers: 2 } }, res, jest.fn());

    expect(stripeInstance.subscriptions.update).toHaveBeenCalledWith('sub_family', expect.objectContaining({
      items: [{ id: 'extra', quantity: 2 }],
      proration_behavior: 'always_invoice',
      payment_behavior: 'pending_if_incomplete',
    }));
    expect(getPrisma().systemUser.update).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ returnCode: 409, returnData: { url: invoiceUrl } });
  });

  test('returns the outstanding invoice without creating a second billing change', async () => {
    stripeInstance.subscriptions.retrieve.mockResolvedValue({
      ...subscription, pending_update: {}, latest_invoice: { hosted_invoice_url: invoiceUrl },
    });
    const res = makeRes();
    await changeAdditionalMembers({ user: { id: 'u' }, body: { extraMembers: 2 } }, res, jest.fn());

    expect(stripeInstance.subscriptions.retrieve).toHaveBeenCalledWith('sub_family', { expand: ['latest_invoice'] });
    expect(stripeInstance.subscriptions.update).not.toHaveBeenCalled();
    expect(res.body).toMatchObject({ returnCode: 409, returnData: { url: invoiceUrl } });
  });
});

test('checkout refuses retired yearly offers', async () => {
  const res = makeRes();
  await createCheckoutSession({ user: { id: 'u' }, body: { tier: 'legacy_sower', interval: 'year' } }, res);
  expect(res.statusCode).toBe(400);
  expect(stripeInstance.checkout.sessions.create).not.toHaveBeenCalled();
});

describe('annual study checkout', () => {
  let old;
  const env = {
    STRIPE_FAMILY_YEARLY_PRICE_ID: 'price_family_year',
    STRIPE_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID: 'price_extra_year',
  };
  beforeEach(() => {
    old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    const db = getPrisma();
    db.$transaction = jest.fn(callback => callback(db));
    db.$queryRaw = jest.fn();
    db.systemUser.findUnique.mockResolvedValue({ id: 'annual', email: 'annual@example.com', stripeCustomerId: 'cus_annual', subscriptionTier: 'free' });
    db.subscriptionTier.findUnique.mockResolvedValue(null);
    stripeInstance.customers.retrieve.mockResolvedValue({ id: 'cus_annual' });
    stripeInstance.subscriptions.list.mockResolvedValue({ data: [] });
    stripeInstance.checkout.sessions.list = jest.fn().mockResolvedValue({ data: [] });
    stripeInstance.checkout.sessions.expire = jest.fn();
    stripeInstance.checkout.sessions.create.mockResolvedValue({ url: 'https://checkout.stripe.com/annual' });
    stripeInstance.prices.retrieve.mockImplementation(async id => ({
      id, active: true, currency: 'usd', unit_amount: id === 'price_extra_year' ? 5090 : 29580,
      product: { id: id === 'price_extra_year' ? 'prod_extra' : 'prod_family', active: true,
        metadata: { tierId: 'family', exegesisStudyPlan: 'family' } },
      recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
    }));
  });
  afterEach(() => {
    for (const key of Object.keys(env)) {
      if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key];
    }
  });
  test('uses verified annual base and discounted seat prices and records the interval', async () => {
    const res = makeRes();
    await createCheckoutSession({ user: { id: 'annual' }, body: { tier: 'family', interval: 'year', extraMembers: 2 } }, res);
    expect(res.body.returnCode).toBe(200);
    expect(stripeInstance.checkout.sessions.create).toHaveBeenCalledWith(expect.objectContaining({
      line_items: [{ price: 'price_family_year', quantity: 1 }, { price: 'price_extra_year', quantity: 2 }],
      metadata: expect.objectContaining({ interval: 'year' }),
    }));
  });
  test('does not reuse an open monthly Checkout session for an annual purchase', async () => {
    stripeInstance.checkout.sessions.list.mockResolvedValue({ data: [{
      id: 'cs_month', url: 'https://checkout.stripe.com/month',
      metadata: { userId: 'annual', tier: 'family', interval: 'month', extraMembers: '0' },
    }] });
    const res = makeRes();
    await createCheckoutSession({ user: { id: 'annual' }, body: { tier: 'family', interval: 'year' } }, res);
    expect(res.body.returnData.url).toBe('https://checkout.stripe.com/annual');
  });
  test('refuses mismatched annual prices before touching customer billing', async () => {
    stripeInstance.prices.retrieve.mockResolvedValue({
      active: true, currency: 'usd', unit_amount: 29580, product: { active: true, metadata: { tierId: 'family' } },
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' },
    });
    const res = makeRes();
    await createCheckoutSession({ user: { id: 'annual' }, body: { tier: 'family', interval: 'year' } }, res);
    expect(res.body.returnCode).toBe(409);
    expect(stripeInstance.checkout.sessions.create).not.toHaveBeenCalled();
  });
  test('mode-specific prices override old-account database and environment mappings', async () => {
    const keys = ['STRIPE_SECRET_KEY', 'STRIPE_TEST_FAMILY_YEARLY_PRICE_ID', 'STRIPE_TEST_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID'];
    const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    process.env.STRIPE_SECRET_KEY = 'sk_test_fixture';
    process.env.STRIPE_TEST_FAMILY_YEARLY_PRICE_ID = 'price_new_account_base';
    process.env.STRIPE_TEST_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID = 'price_new_account_extra';
    getPrisma().subscriptionTier.findUnique.mockResolvedValue({ stripePriceId: 'price_old_account_base', isActive: true });
    stripeInstance.prices.retrieve.mockImplementation(async id => ({
      id, active: true, currency: 'usd', unit_amount: id.endsWith('_extra') ? 5090 : 29580,
      product: { active: true, metadata: { tierId: 'family', exegesisStudyPlan: 'family' } },
      recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' },
    }));
    try {
      const res = makeRes();
      await createCheckoutSession({ user: { id: 'annual' }, body: { tier: 'family', interval: 'year', extraMembers: 1 } }, res);
      expect(res.body.returnCode).toBe(200);
      expect(stripeInstance.checkout.sessions.create).toHaveBeenCalledWith(expect.objectContaining({
        line_items: [{ price: 'price_new_account_base', quantity: 1 }, { price: 'price_new_account_extra', quantity: 1 }],
      }));
      expect(stripeInstance.prices.retrieve).not.toHaveBeenCalledWith('price_old_account_base', expect.anything());
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
      }
    }
  });
  test('publishes annual availability separately so older clients retain three monthly plans', async () => {
    const res = makeRes();
    await listStudyPlans({}, res);
    expect(res.body.returnData.plans).toHaveLength(3);
    expect(res.body.returnData.annualPlans).toHaveLength(3);
    expect(res.body.returnData.annualPlans).toContainEqual(expect.objectContaining({
      id: 'family', interval: 'year', price: 29580, extraPrice: 5090, checkoutAvailable: true,
    }));
  });
});

test('checkout rejects the old $7.78 Stripe price before charging', async () => {
  getPrisma().systemUser.findUnique.mockResolvedValue({ id: 'u', subscriptionTier: 'free' });
  getPrisma().subscriptionTier.findUnique.mockResolvedValue({ stripePriceId: 'price_old' });
  stripeInstance.prices.retrieve.mockResolvedValue({ active: true, currency: 'usd', unit_amount: 778, recurring: { interval: 'month', interval_count: 1 } });
  const res = makeRes();
  await createCheckoutSession({ user: { id: 'u' }, body: { tier: 'covenant_sower', interval: 'month' } }, res);
  expect(res.statusCode).toBe(409);
  expect(stripeInstance.checkout.sessions.create).not.toHaveBeenCalled();
});

describe("getSubscriptionStatus — single-response guarantee", () => {
  test("localizes tier metadata without changing entitlement codes or prices", async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValueOnce({ subscriptionTier: "free" }).mockResolvedValue(null);
    const tier = { id: "free", name: "Free", description: "Study tools", features: ["Notes"], price: 0 };
    prisma.subscriptionTier.findUnique.mockResolvedValueOnce(tier);
    getStripeInstance().customers.list.mockResolvedValue({ data: [] });
    require("../../utils/translator.js").translateMany.mockResolvedValueOnce(["Grátis", "Ferramentas de estudo", "Notas"]);
    const res = makeRes();
    await getSubscriptionStatus({ user: { id: "u1" }, query: { lang: "pt" } }, res);
    expect(res.body.returnData).toMatchObject({
      subscriptionTier: "free",
      tierMeta: { id: "free", name: "Grátis", description: "Ferramentas de estudo", features: ["Notas"], price: 0 },
    });
    expect(tier.features).toEqual(["Notes"]);
  });

  test("free user with NO Stripe customers gets exactly one response (no double send)", async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValueOnce({
      subscriptionTier: "free",
      accessExpiresAt: null,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      legacySowerSlot: null,
    }).mockResolvedValue(null);
    prisma.subscriptionTier.findUnique.mockResolvedValue({
      id: "free",
      name: "Free",
    });

    const stripeInstance = getStripeInstance();
    stripeInstance.customers.list.mockResolvedValue({ data: [] });

    const req = { user: { id: "u1", email: "reader@example.com" } };
    const res = makeRes();

    await expect(getSubscriptionStatus(req, res)).resolves.not.toThrow();

    // Exactly one response was sent — and it is the outer 200, not a 500.
    expect(res.json).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.body.returnCode).toBe(200);
    expect(res.body.returnData.subscriptionTier).toBe("free");
  });

  test("a free user is not re-entitled by an active retired Stripe subscription", async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValueOnce({
      subscriptionTier: "free",
      accessExpiresAt: null,
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      legacySowerSlot: null,
    }).mockResolvedValue(null);
    prisma.systemUser.update.mockResolvedValue({});
    prisma.subscriptionTier.findFirst.mockResolvedValue(null); // price not in DB → Stripe lookup
    prisma.subscriptionTier.findUnique.mockResolvedValue({
      id: "covenant_sower",
      name: "Covenant Sower",
    });

    const stripeInstance = getStripeInstance();
    stripeInstance.customers.list.mockResolvedValue({
      data: [{ id: "cus_1" }],
    });
    stripeInstance.subscriptions.list.mockResolvedValue({
      data: [
        {
          id: "sub_1",
          current_period_end: Math.floor(Date.now() / 1000) + 86400,
          items: {
            data: [
              { price: { id: "price_1", recurring: { interval: "month" } } },
            ],
          },
          _customerId: "cus_1",
        },
      ],
    });
    stripeInstance.prices.retrieve.mockResolvedValue({
      id: "price_1",
      product: {
        name: "Covenant Sower",
        metadata: { tierId: "covenant_sower" },
      },
    });

    const req = { user: { id: "u1", email: "reader@example.com" } };
    const res = makeRes();

    await expect(getSubscriptionStatus(req, res)).resolves.not.toThrow();

    expect(res.json).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.body.returnCode).toBe(200);
    expect(res.body.returnData.subscriptionTier).toBe("free");
    expect(prisma.systemUser.update).not.toHaveBeenCalled();
  });

  test("recovers an active plan from the linked customer even when the login email differs", async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValueOnce({ subscriptionTier: "free", stripeCustomerId: "cus_linked" });
    prisma.subscriptionTier.findFirst.mockResolvedValue({ id: "individual_monthly" });
    stripeInstance.subscriptions.list.mockResolvedValue({
      data: [{
        id: "sub_linked",
        metadata: { userId: "u1" },
        items: { data: [{ price: { id: "price_individual_monthly", recurring: { interval: "month" } }, current_period_end: 2208988800 }] },
      }],
    });
    const res = makeRes();
    await getSubscriptionStatus({ user: { id: "u1", email: "login@example.com" } }, res);

    expect(stripeInstance.customers.list).not.toHaveBeenCalled();
    expect(prisma.systemUser.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: {
        subscriptionTier: "individual_monthly", stripeCustomerId: "cus_linked",
        stripeSubscriptionId: "sub_linked", accessExpiresAt: new Date(2208988800 * 1000), subscriptionSeatLimit: 1,
      },
    });
    expect(res.body.returnData).toMatchObject({ userId: "u1", subscriptionTier: "individual_monthly" });
  });

  test("a stored retired tier returns free while looking for a replacement", async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValue({
      subscriptionTier: "covenant_sower",
      accessExpiresAt: new Date(),
      stripeCustomerId: "cus_1",
      stripeSubscriptionId: "sub_1",
      legacySowerSlot: null,
    });
    prisma.subscriptionTier.findUnique.mockResolvedValue({
      id: "covenant_sower",
      name: "Covenant Sower",
    });

    const stripeInstance = getStripeInstance();
    stripeInstance.subscriptions.list.mockResolvedValue({ data: [] });
    stripeInstance.customers.list.mockResolvedValue({ data: [] });

    const req = { user: { id: "u1", email: "reader@example.com" } };
    const res = makeRes();

    await expect(getSubscriptionStatus(req, res)).resolves.not.toThrow();

    expect(res.json).toHaveBeenCalledTimes(1);
    expect(res.body.returnCode).toBe(200);
    expect(res.body.returnData).toMatchObject({ subscriptionTier: "free", accessExpiresAt: null });
  });
});

describe('Stripe cancellation status consistency', () => {
  const paidUser = () => ({ subscriptionTier: 'individual_monthly', stripeCustomerId: 'cus_test', stripeSubscriptionId: 'sub_test', accessExpiresAt: new Date('2030-01-01'), accountStatus: 'active', subscriptionSeatLimit: 1 });
  test('refresh preserves the failed renewal deadline and billing link after grace expires', async () => {
    const prisma = getPrisma();
    const owner = { ...paidUser(), id: 'u', failedRenewalInvoiceId: 'in_1', accessExpiresAt: new Date(1000) };
    prisma.systemUser.findUnique.mockResolvedValue(owner);
    prisma.$transaction = async callback => callback(prisma);
    stripeInstance.subscriptions.retrieve.mockResolvedValue({ id: 'sub_test', status: 'past_due', customer: 'cus_test',
      latest_invoice: { id: 'in_1', attempted: true, status: 'open', created: 100, billing_reason: 'subscription_cycle' } });
    const res = makeRes();
    await getSubscriptionStatus({ user: { id: 'u' } }, res);
    expect(res.body.returnData).toMatchObject({ stripeSubscriptionId: 'sub_test', accessExpiresAt: new Date(1000).toISOString(),
      renewalGraceUntil: new Date(1000).toISOString() });
    expect(prisma.systemUser.update).not.toHaveBeenCalled();
  });
  test('immediate Stripe cancellation clears database and response access', async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValue(paidUser());
    prisma.systemUser.update.mockResolvedValue({});
    prisma.subscriptionTier.findUnique.mockResolvedValue({ id: 'free' });
    stripeInstance.subscriptions.retrieve.mockResolvedValue({ id: 'sub_test', status: 'canceled' });
    stripeInstance.subscriptions.list.mockResolvedValue({ data: [] });
    const res = makeRes();
    await getSubscriptionStatus({ user: { id: 'u' } }, res);
    expect(prisma.systemUser.update).toHaveBeenCalledWith({ where: expect.objectContaining({ id: 'u', stripeSubscriptionId: 'sub_test' }), data: { subscriptionTier: 'free', stripeSubscriptionId: null, accessExpiresAt: null, subscriptionSeatLimit: 0 } });
    expect(res.body.returnData).toMatchObject({ subscriptionTier: 'free', stripeSubscriptionId: null, accessExpiresAt: null });
    expect(res.json).toHaveBeenCalledTimes(1);
  });
  test('scheduled cancellation retains access only through the actual paid period', async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValue(paidUser());
    prisma.subscriptionTier.findUnique.mockResolvedValue({ id: 'individual_monthly' });
    prisma.subscriptionTier.findFirst.mockResolvedValue({ id: 'individual_monthly' });
    const end = 1893456000;
    stripeInstance.subscriptions.retrieve.mockResolvedValue({ id: 'sub_test', status: 'active', cancel_at_period_end: true, current_period_end: end, items: { data: [{ price: { id: 'price_individual_monthly', recurring: { interval: 'month' } } }] } });
    const res = makeRes();
    await getSubscriptionStatus({ user: { id: 'u' } }, res);
    expect(res.body.returnData.subscriptionTier).toBe('individual_monthly');
    expect(new Date(res.body.returnData.accessExpiresAt).getTime()).toBe(end * 1000);
  });
});

describe("createCheckoutSession — redirect URLs", () => {
  const setupUser = () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValue({
      id: "u1",
      email: "reader@example.com",
      firstName: "Reader",
      lastName: "Example",
      subscriptionTier: "free",
      stripeCustomerId: "cus_1",
      stripeSubscriptionId: null,
    });
    prisma.subscriptionTier.findUnique.mockResolvedValue({
      id: "legacy_sower_monthly",
      stripePriceId: "price_legacy_monthly",
    });
  };

  test("builds a single-slash deep link for app requests (no url_invalid)", async () => {
    setupUser();
    const stripeInstance = getStripeInstance();
    stripeInstance.customers.retrieve.mockResolvedValue({ id: "cus_1" });
    stripeInstance.subscriptions.retrieve.mockResolvedValue(null);
    stripeInstance.subscriptions.list.mockResolvedValue({ data: [] });
    stripeInstance.checkout.sessions.create.mockResolvedValue({
      id: "cs_1",
      url: "https://checkout.stripe.com/cs_1",
    });

    const res = makeRes();
    await createCheckoutSession(
      {
        headers: { "user-agent": "okhttp" }, // no origin → treated as app
        body: { tier: "legacy_sower", interval: "month" },
        user: { id: "u1" },
      },
      res,
    );

    const args = stripeInstance.checkout.sessions.create.mock.calls[0][0];
    expect(args.success_url).toBe("exegesis://sower?subscription=success");
    expect(args.cancel_url).toBe("exegesis://sower?subscription=cancelled");
    expect(args.success_url).not.toContain(":///");
  });

  test("builds a https URL for web requests", async () => {
    setupUser();
    const stripeInstance = getStripeInstance();
    stripeInstance.customers.retrieve.mockResolvedValue({ id: "cus_1" });
    stripeInstance.subscriptions.retrieve.mockResolvedValue(null);
    stripeInstance.subscriptions.list.mockResolvedValue({ data: [] });
    stripeInstance.checkout.sessions.create.mockResolvedValue({
      id: "cs_1",
      url: "https://checkout.stripe.com/cs_1",
    });

    const res = makeRes();
    await createCheckoutSession(
      {
        headers: { origin: "https://app.exegesisproject.org" },
        body: { tier: "legacy_sower", interval: "month" },
        user: { id: "u1" },
      },
      res,
    );

    const args = stripeInstance.checkout.sessions.create.mock.calls[0][0];
    expect(args.success_url).toBe(
      "https://app.exegesisproject.org/sower?subscription=success",
    );
    expect(args.cancel_url).toBe(
      "https://app.exegesisproject.org/sower?subscription=cancelled",
    );
  });
});

describe("createCheckoutSession — one subscription per user", () => {
  test("rejects a second checkout for the same active plan", async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValue({
      id: "u1",
      email: "reader@example.com",
      firstName: "Reader",
      lastName: "Example",
      subscriptionTier: "free",
      stripeCustomerId: "cus_1",
      stripeSubscriptionId: "sub_1",
    });
    prisma.subscriptionTier.findUnique.mockResolvedValue({
      id: "legacy_sower_monthly",
      stripePriceId: "price_legacy_monthly",
    });

    const stripeInstance = getStripeInstance();
    stripeInstance.customers.retrieve.mockResolvedValue({ id: "cus_1" });
    stripeInstance.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      current_period_end: 2208988800,
      items: { data: [{ id: "si_1", price: { id: "price_legacy_monthly" } }] },
    });

    const res = makeRes();
    await createCheckoutSession(
      {
        body: { tier: "legacy_sower", interval: "month" },
        user: { id: "u1" },
      },
      res,
    );

    expect(res.statusCode).toBe(409);
    expect(res.body.returnMessage).toMatch(
      /already have an active subscription/i,
    );
    expect(res.body.returnData.reason).toBe("already_subscribed");
    expect(prisma.systemUser.update).toHaveBeenCalledWith({
      where: { id: "u1" },
      data: expect.objectContaining({ subscriptionTier: "legacy_sower_monthly", stripeSubscriptionId: "sub_1" }),
    });
    expect(stripeInstance.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripeInstance.subscriptions.update).not.toHaveBeenCalled();
  });

  test("changes the existing subscription item instead of creating another subscription", async () => {
    const prisma = getPrisma();
    prisma.systemUser.findUnique.mockResolvedValue({
      id: "u1",
      email: "reader@example.com",
      firstName: "Reader",
      lastName: "Example",
      subscriptionTier: "legacy_sower_monthly",
      stripeCustomerId: "cus_1",
      stripeSubscriptionId: "sub_1",
    });
    prisma.subscriptionTier.findUnique.mockResolvedValue({
      id: "covenant_sower_monthly",
      stripePriceId: "price_covenant_monthly",
    });
    prisma.subscriptionTier.findFirst.mockResolvedValue({ id: "legacy_sower_monthly" });

    const stripeInstance = getStripeInstance();
    stripeInstance.customers.retrieve.mockResolvedValue({ id: "cus_1" });
    stripeInstance.subscriptions.retrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      items: { data: [{ id: "si_1", price: { id: "price_legacy_monthly" } }] },
    });
    stripeInstance.subscriptions.update.mockResolvedValue({ id: "sub_1" });

    const res = makeRes();
    await createCheckoutSession(
      {
        headers: { origin: "https://app.exegesisproject.org" },
        body: { tier: "covenant_sower", interval: "month" },
        user: { id: "u1" },
      },
      res,
    );

    expect(res.body.returnCode).toBe(200);
    expect(stripeInstance.subscriptions.update).toHaveBeenCalledWith(
      "sub_1",
      expect.objectContaining({
        items: [{ id: "si_1", price: "price_covenant_monthly" }],
      }),
    );
    expect(stripeInstance.checkout.sessions.create).not.toHaveBeenCalled();
  });
});

describe("listTiers field-safe translation", () => {
  test("never publishes retired tiers from the historical database catalogue", async () => {
    const prisma = getPrisma();
    const translator = require("../../utils/translator.js");
    const tier = {
      id: "legacy_sower_monthly",
      name: "Legacy Sower",
      description: "For committed readers",
      price: 3.33,
      currency: "usd",
      interval: "month",
      stripeProductId: "prod_legacy",
      stripePriceId: "price_legacy",
      features: ["Advanced study", "Legacy badge"],
      isActive: true,
      sortOrder: 1,
      maxSlots: 1000,
      isFeatured: true,
    };
    prisma.subscriptionTier.findMany.mockResolvedValue([tier]);
    translator.translateMany.mockResolvedValue([
      "Lecture gratuite", "Lecture biblique", "Verset quotidien", "Outils de base", "Lecture biblique et outils",
    ]);

    const res = makeRes();
    await listTiers({ body: { lang: "fr" } }, res);

    expect(translator.normalizeLanguage).toHaveBeenCalledWith("fr");
    expect(res.body.returnData.tiers).toHaveLength(1);
    expect(res.body.returnData.tiers[0].id).toBe("free");
    expect(res.body.returnData.tiers.some(item => /legacy|covenant/i.test(item.id + item.name))).toBe(false);
    expect(translator.translateMany).toHaveBeenCalledWith(expect.not.arrayContaining(["Legacy Sower"]), "fr");
  });

  test("defaults language to English and leaves fallback fields unchanged", async () => {
    const prisma = getPrisma();
    const translator = require("../../utils/translator.js");
    prisma.subscriptionTier.findMany.mockResolvedValue([]);
    translator.translateMany.mockClear();

    const res = makeRes();
    await listTiers({ body: {} }, res);

    expect(translator.normalizeLanguage).toHaveBeenCalledWith("en");
    expect(translator.translateMany).not.toHaveBeenCalled();
    expect(res.body.returnData.tiers[0]).toEqual(
      expect.objectContaining({
        id: "free",
        name: "Free",
        price: 0,
        currency: "usd",
        interval: "none",
        features: ["Bible reading", "Daily verse", "Basic tools"],
        isActive: true,
        sortOrder: 0,
      }),
    );
  });

  test("returns only the free fallback when translation fails and retired tiers are excluded", async () => {
    const prisma = getPrisma();
    const translator = require("../../utils/translator.js");
    const tier = {
      id: "covenant_sower_monthly",
      name: "Covenant Sower",
      description: "Full access",
      price: 7.77,
      currency: "usd",
      interval: "month",
      features: ["Priority support"],
      isActive: true,
      sortOrder: 2,
      maxSlots: null,
    };
    prisma.subscriptionTier.findMany.mockResolvedValue([tier]);
    translator.translateMany.mockRejectedValue(
      new Error("provider unavailable"),
    );

    const res = makeRes();
    await listTiers({ body: { lang: "fr" } }, res);

    expect(res.body.returnData.tiers).toEqual([
      expect.objectContaining({
        id: "free", name: "Free", price: 0, currency: "usd", interval: "none",
        isActive: true, sortOrder: 0, checkoutAvailable: false, source: "fallback",
      }),
    ]);
  });
});

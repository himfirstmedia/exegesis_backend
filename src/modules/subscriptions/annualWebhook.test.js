const mockStripe = {
  webhooks: { constructEvent: jest.fn() },
  subscriptions: { retrieve: jest.fn() },
};
jest.mock('stripe', () => jest.fn(() => mockStripe));
jest.mock('../../config/db.js', () => ({ prisma: {
  $transaction: jest.fn(callback => callback(require('../../config/db.js').prisma)),
  $executeRaw: jest.fn(),
  stripeWebhookReceipt: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
  subscriptionEvent: { create: jest.fn() },
  subscriptionTier: { findFirst: jest.fn() },
  systemUser: { findUnique: jest.fn(), update: jest.fn() },
} }));
const { prisma } = require('../../config/db.js');
const { handleStripeWebhook } = require('./webhook.js');
const res = () => ({ json: jest.fn(), status: jest.fn().mockReturnThis() });

beforeEach(() => {
  jest.clearAllMocks();
  prisma.subscriptionTier.findFirst.mockResolvedValue(null);
  prisma.systemUser.findUnique.mockResolvedValue({ id: 'u', subscriptionTier: 'free', accountStatus: 'active' });
  mockStripe.webhooks.constructEvent.mockReturnValue({
    id: 'evt_year', type: 'checkout.session.completed', livemode: false, data: { object: {
      metadata: { userId: 'u', tier: 'family', interval: 'year' },
      customer: 'cus_year', subscription: 'sub_year', payment_status: 'paid',
    } },
  });
});

test('verified annual payment activates the base annual tier and discounted extra seats', async () => {
  const saved = process.env.STRIPE_FAMILY_YEARLY_PRICE_ID;
  const savedExtra = process.env.STRIPE_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID;
  process.env.STRIPE_FAMILY_YEARLY_PRICE_ID = 'price_year';
  process.env.STRIPE_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID = 'price_extra_year';
  try {
    const price = (id, cents) => ({ id, unit_amount: cents, active: true, currency: 'usd',
      recurring: { interval: 'year', interval_count: 1, usage_type: 'licensed' } });
    mockStripe.subscriptions.retrieve.mockResolvedValue({
      status: 'active', current_period_end: 2208988800,
      items: { data: [
        { price: price('price_extra_year', 5090), quantity: 2 },
        { price: price('price_year', 29580), quantity: 1 },
      ] },
    });
    await handleStripeWebhook({ headers: { 'stripe-signature': 'test' }, body: 'signed' }, res());
    expect(prisma.systemUser.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ subscriptionTier: 'family', subscriptionSeatLimit: 7,
        accessExpiresAt: new Date(2208988800 * 1000) }),
    }));
  } finally {
    if (saved === undefined) delete process.env.STRIPE_FAMILY_YEARLY_PRICE_ID; else process.env.STRIPE_FAMILY_YEARLY_PRICE_ID = saved;
    if (savedExtra === undefined) delete process.env.STRIPE_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID; else process.env.STRIPE_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID = savedExtra;
  }
});

test('an unpaid Checkout does not grant access', async () => {
  const event = mockStripe.webhooks.constructEvent();
  event.data.object.payment_status = 'unpaid';
  await handleStripeWebhook({ headers: { 'stripe-signature': 'test' }, body: 'signed' }, res());
  expect(prisma.systemUser.update).not.toHaveBeenCalled();
});

test('a transient renewal failure releases the Stripe event for retry', async () => {
  mockStripe.webhooks.constructEvent.mockReturnValue({
    id: 'evt_renewal', type: 'invoice.payment_succeeded', livemode: false,
    data: { object: { subscription: 'sub_year', billing_reason: 'subscription_cycle' } },
  });
  prisma.systemUser.findUnique.mockResolvedValue({
    id: 'u', subscriptionTier: 'family', stripeSubscriptionId: 'sub_year', accountStatus: 'active',
  });
  mockStripe.subscriptions.retrieve.mockRejectedValue(new Error('Stripe unavailable'));
  const response = res();
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await handleStripeWebhook({ headers: { 'stripe-signature': 'test' }, body: 'signed' }, response);
    expect(response.status).toHaveBeenCalledWith(500);
    await expect(prisma.$transaction.mock.results[0].value).rejects.toThrow('Stripe unavailable');
  } finally {
    log.mockRestore();
  }
});

test('a paid renewal updates the linked subscription expiry from Stripe', async () => {
  mockStripe.webhooks.constructEvent.mockReturnValue({
    id: 'evt_renewal', type: 'invoice.payment_succeeded', livemode: false,
    data: { object: { parent: { subscription_details: { subscription: 'sub_year' } }, billing_reason: 'subscription_cycle' } },
  });
  prisma.systemUser.findUnique.mockResolvedValue({
    id: 'u', subscriptionTier: 'family', stripeSubscriptionId: 'sub_year', accountStatus: 'active',
  });
  mockStripe.subscriptions.retrieve.mockResolvedValue({
    status: 'active', current_period_end: 2208988800, items: { data: [] },
  });
  await handleStripeWebhook({ headers: { 'stripe-signature': 'test' }, body: 'signed' }, res());
  expect(prisma.systemUser.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ stripeSubscriptionId: 'sub_year', accessExpiresAt: new Date(2208988800 * 1000) }),
  }));
  expect(prisma.subscriptionEvent.create).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ eventType: 'renewed', stripeEventId: 'evt_renewal' }),
  }));
});

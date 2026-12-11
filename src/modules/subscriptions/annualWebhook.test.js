const mockStripe = {
  webhooks: { constructEvent: jest.fn() },
  subscriptions: { retrieve: jest.fn() },
};
jest.mock('stripe', () => jest.fn(() => mockStripe));
jest.mock('../../config/db.js', () => ({ prisma: {
  stripeWebhookReceipt: { create: jest.fn(), delete: jest.fn() },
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
      customer: 'cus_year', subscription: 'sub_year',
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

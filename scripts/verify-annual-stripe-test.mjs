/** Explicit test-mode opt-in, disposable localhost DB/accounts, always cleanup. */
import { config } from 'dotenv';
import Stripe from 'stripe';
import { randomUUID } from 'node:crypto';
import { modeStripeKey, stripeValue } from '../src/modules/subscriptions/stripeEnvironment.js';
import { STUDY_PLANS, studyPlan } from '../src/modules/subscriptions/planPolicy.js';
config({ quiet: true });
if (!process.argv.includes('--run')) throw new Error('Pass --run to create disposable Stripe test objects.');
const database = new URL(process.env.E2E_DATABASE_URL || '');
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !database.pathname.endsWith('_e2e')) {
  throw new Error('E2E_DATABASE_URL must be a disposable localhost *_e2e database.');
}
if (!process.env.STRIPE_SECRET_KEY?.startsWith('sk_test_')) throw new Error('Stripe test key required');
process.env.DATABASE_URL = database.toString();
process.env.NODE_ENV = 'test';
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 15000 });
const expectedAccount = process.argv.find(arg => arg.startsWith('--account='))?.slice('--account='.length);
if (!expectedAccount?.startsWith('acct_')) throw new Error('Pass --account=acct_... to select the exact sandbox.');
if ((await stripe.accounts.retrieve()).id !== expectedAccount) throw new Error('Wrong Stripe test account');
const { prisma } = await import('../src/config/db.js');
const { createCheckoutSession, createPortalSession, changeAdditionalMembers, getSubscriptionStatus, listStudyPlans } =
  await import('../src/modules/subscriptions/controller.js');
const { getSeatEntitlement } = await import('../src/modules/subscriptions/seats.js');
const { handleStripeWebhook } = await import('../src/modules/subscriptions/webhook.js');
const userId = randomUUID(), memberId = randomUUID();
const receipts = [];
const signingSecret = 'whsec_disposable_annual_integration';
process.env.STRIPE_WEBHOOK_SECRET = signingSecret;
process.env[modeStripeKey('STRIPE_WEBHOOK_SECRET')] = signingSecret;
let customer, subscription, checkout;
let failed = false;
const check = (name, pass) => { if (!pass) throw new Error(name); console.log(`PASS ${name}`); };
const res = () => ({ headersSent: false, status() { return this; }, json(body) {
  this.body = body; this.headersSent = true; return this;
} });
const userData = (id, name) => ({
  id, email: `annual-e2e-${id}@example.invalid`, username: `annual-e2e-${id}`,
  password: 'disabled-e2e-account-not-a-login-hash', firstName: name, lastName: 'Test',
  phoneNumber: '', gender: 'Not specified', emailVerified: true, accountStatus: 'active',
});
async function webhook(type, object, eventId = `evt_annual_${randomUUID()}`) {
  const body = JSON.stringify({ id: eventId, type, data: { object } });
  const signature = stripe.webhooks.generateTestHeaderString({ payload: body, secret: signingSecret });
  receipts.push(eventId);
  const response = res();
  await handleStripeWebhook({ body: Buffer.from(body), headers: { 'stripe-signature': signature } }, response);
  check(`${type} accepted`, response.body?.received === true);
  return { response, eventId };
}
try {
  const catalogue = res();
  await listStudyPlans({}, catalogue);
  check('three monthly options remain', catalogue.body.returnData.plans.length === 3);
  check('three verified annual options exist', catalogue.body.returnData.annualPlans.every(p => p.checkoutAvailable));
  await prisma.systemUser.create({ data: userData(userId, 'Owner') });
  await prisma.systemUser.create({ data: userData(memberId, 'Member') });
  customer = await stripe.customers.create({ metadata: { userId, purpose: 'annual-plan-e2e' } });
  await prisma.systemUser.update({ where: { id: userId }, data: { stripeCustomerId: customer.id } });
  for (const interval of ['month', 'year']) for (const tier of Object.keys(STUDY_PLANS)) {
    const plan = studyPlan(tier, interval);
    const extraMembers = plan.extraPrice ? 2 : 0;
    const response = res();
    await createCheckoutSession({
      user: { id: userId }, headers: { origin: 'http://localhost:8080' },
      body: { tier, interval, extraMembers, returnTo: '/sower' },
    }, response);
    check(`${tier} ${interval} Checkout returns a hosted URL`, response.body?.returnCode === 200 && response.body.returnData.url);
    checkout = (await stripe.checkout.sessions.list({ customer: customer.id, status: 'open' })).data[0];
    const items = await stripe.checkout.sessions.listLineItems(checkout.id);
    check(`${tier} ${interval} base and seats have exact amounts and cadence`,
      items.data.reduce((sum, item) => sum + item.amount_subtotal, 0) === plan.price + extraMembers * (plan.extraPrice || 0) &&
      items.data.every(item => item.price.recurring.interval === interval) && checkout.livemode === false);
    await stripe.checkout.sessions.expire(checkout.id);
    checkout = null;
  }
  const checkoutResponse = res();
  await createCheckoutSession({
    user: { id: userId }, headers: { origin: 'http://localhost:8080' },
    body: { tier: 'family', interval: 'year', extraMembers: 2, returnTo: '/sower' },
  }, checkoutResponse);
  check('annual Checkout returns a hosted URL', checkoutResponse.body?.returnCode === 200 && checkoutResponse.body.returnData.url);
  const sessions = await stripe.checkout.sessions.list({ customer: customer.id, status: 'open' });
  checkout = sessions.data[0];
  const lines = await stripe.checkout.sessions.listLineItems(checkout.id);
  check('Checkout contains exact annual base and two discounted seats',
    lines.data.reduce((sum, line) => sum + line.amount_subtotal, 0) === 39760 &&
    lines.data.every(line => line.price.recurring.interval === 'year'));
  await stripe.checkout.sessions.expire(checkout.id);
  checkout = null;
  const method = await stripe.paymentMethods.attach('pm_card_visa', { customer: customer.id });
  subscription = await stripe.subscriptions.create({
    customer: customer.id, default_payment_method: method.id,
    items: [{ price: stripeValue('STRIPE_FAMILY_YEARLY_PRICE_ID') },
      { price: stripeValue('STRIPE_FAMILY_EXTRA_MEMBER_YEARLY_PRICE_ID'), quantity: 2 }],
    metadata: { userId, tier: 'family', interval: 'year', purpose: 'annual-plan-e2e' },
  });
  check('sandbox annual payment activates subscription', subscription.status === 'active' && subscription.livemode === false);
  const object = { customer: customer.id, subscription: subscription.id, metadata: { userId, tier: 'family', interval: 'year' } };
  const first = await webhook('checkout.session.completed', object);
  const replay = await webhook('checkout.session.completed', object, first.eventId);
  check('signed webhook replay is idempotent', replay.response.body.duplicate === true);
  let owner = await prisma.systemUser.findUnique({ where: { id: userId } });
  check('annual webhook stores correct tier, expiry and 7 seats', owner.subscriptionTier === 'family' &&
    owner.subscriptionSeatLimit === 7 && owner.accessExpiresAt > new Date());
  const portal = res();
  await createPortalSession({ user: { id: userId }, headers: { origin: 'http://localhost:8080' } }, portal);
  check('sandbox billing portal returns a hosted management URL',
    portal.body?.returnCode === 200 && portal.body.returnData.url.startsWith('https://billing.stripe.com/'));
  await prisma.subscriptionSeat.create({ data: {
    ownerId: userId, subscriptionId: subscription.id, email: userData(memberId, '').email,
    memberId, invitedUserId: memberId, acceptedAt: new Date(),
  } });
  check('member inherits annual access', (await getSeatEntitlement(memberId))?.subscriptionTier === 'family');
  const change = res();
  await changeAdditionalMembers({ user: { id: userId }, body: { extraMembers: 3 } }, change, error => { throw error; });
  check('annual owner can add a prorated seat', change.body?.returnCode === 200 && change.body.returnData.limit === 8);
  await stripe.subscriptions.update(subscription.id, { cancel_at_period_end: true });
  const status = res();
  await getSubscriptionStatus({ user: { id: userId } }, status);
  check('scheduled cancellation preserves paid annual access', status.body?.returnData.subscriptionTier === 'family');
  const cancelled = await stripe.subscriptions.cancel(subscription.id);
  await webhook('customer.subscription.deleted', cancelled);
  owner = await prisma.systemUser.findUnique({ where: { id: userId } });
  check('cancellation revokes owner and inherited member access',
    owner.subscriptionTier === 'free' && !(await getSeatEntitlement(memberId)));
} catch (error) {
  console.error('FAIL', error.message);
  failed = true;
} finally {
  try {
    if (checkout) await stripe.checkout.sessions.expire(checkout.id);
    if (subscription && (await stripe.subscriptions.retrieve(subscription.id)).status !== 'canceled') {
      await stripe.subscriptions.cancel(subscription.id);
    }
    if (customer) await stripe.customers.del(customer.id);
    await prisma.systemUser.deleteMany({ where: { id: { in: [userId, memberId] } } });
    await prisma.stripeWebhookReceipt.deleteMany({ where: { id: { in: receipts } } });
    console.log('Disposable Stripe test customer/subscription/Checkout and E2E users cleaned up.');
  } catch (error) { console.error('Cleanup needs review:', error.message); failed = true; }
  await prisma.$disconnect();
  process.exit(failed ? 1 : 0);
}

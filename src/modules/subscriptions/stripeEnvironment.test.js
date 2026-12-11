import { hasScopedStripeValue, modeStripeKey, stripeMode, stripeValue } from './stripeEnvironment.js';

const names = ['STRIPE_SECRET_KEY', 'STRIPE_FAMILY_YEARLY_PRICE_ID',
  'STRIPE_TEST_FAMILY_YEARLY_PRICE_ID', 'STRIPE_LIVE_FAMILY_YEARLY_PRICE_ID',
  'STRIPE_WEBHOOK_SECRET', 'STRIPE_TEST_WEBHOOK_SECRET', 'STRIPE_LIVE_WEBHOOK_SECRET'];
let saved;
beforeEach(() => {
  saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
});
afterEach(() => {
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name];
  }
});

test.each(['sk', 'rk'])('changing only the %s key selects the matching prices and signing secret', prefix => {
  process.env.STRIPE_TEST_FAMILY_YEARLY_PRICE_ID = 'price_test';
  process.env.STRIPE_LIVE_FAMILY_YEARLY_PRICE_ID = 'price_live';
  process.env.STRIPE_TEST_WEBHOOK_SECRET = 'whsec_test';
  process.env.STRIPE_LIVE_WEBHOOK_SECRET = 'whsec_live';
  process.env.STRIPE_SECRET_KEY = `${prefix}_test_example`;
  expect(stripeMode()).toBe('TEST');
  expect(stripeValue('STRIPE_FAMILY_YEARLY_PRICE_ID')).toBe('price_test');
  expect(stripeValue('STRIPE_WEBHOOK_SECRET')).toBe('whsec_test');
  process.env.STRIPE_SECRET_KEY = `${prefix}_live_example`;
  expect(stripeMode()).toBe('LIVE');
  expect(stripeValue('STRIPE_FAMILY_YEARLY_PRICE_ID')).toBe('price_live');
  expect(stripeValue('STRIPE_WEBHOOK_SECRET')).toBe('whsec_live');
});

test('legacy configuration stays compatible until mode-specific mappings are provisioned', () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_example';
  process.env.STRIPE_FAMILY_YEARLY_PRICE_ID = 'price_legacy';
  expect(hasScopedStripeValue('STRIPE_FAMILY_YEARLY_PRICE_ID')).toBe(false);
  expect(stripeValue('STRIPE_FAMILY_YEARLY_PRICE_ID')).toBe('price_legacy');
});

test('a blank mode-specific mapping fails closed rather than reusing an old account price', () => {
  process.env.STRIPE_SECRET_KEY = 'sk_live_example';
  process.env.STRIPE_FAMILY_YEARLY_PRICE_ID = 'price_other_account';
  process.env.STRIPE_LIVE_FAMILY_YEARLY_PRICE_ID = '';
  expect(hasScopedStripeValue('STRIPE_FAMILY_YEARLY_PRICE_ID')).toBe(true);
  expect(stripeValue('STRIPE_FAMILY_YEARLY_PRICE_ID')).toBe('');
});

test('a missing active-mode signing secret does not fall back to a legacy secret', () => {
  process.env.STRIPE_SECRET_KEY = 'sk_live_example';
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_legacy';
  process.env.STRIPE_TEST_WEBHOOK_SECRET = 'whsec_test';
  expect(stripeValue('STRIPE_WEBHOOK_SECRET')).toBeUndefined();
});

test('unknown key modes do not invent a live configuration', () => {
  process.env.STRIPE_SECRET_KEY = 'invalid';
  expect(stripeMode()).toBeNull();
  expect(modeStripeKey('STRIPE_WEBHOOK_SECRET')).toBeNull();
});

import { billingPlanItem, isPublishedPlan, MONTHLY_PLAN_CENTS, studySeatLimit } from './planPolicy.js';

test('the owner occupies a seat and only verified add-on quantities increase the limit', () => {
  const old = process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID;
  process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID = 'price_family_extra';
  try {
    const addon = { price: { id: 'price_family_extra', active: true, currency: 'usd', unit_amount: 499,
      recurring: { interval: 'month', interval_count: 1, usage_type: 'licensed' } }, quantity: 2 };
    const base = { price: { id: 'price_family_base' }, quantity: 1 };
    const subscription = { items: { data: [addon, base] } };
    expect(studySeatLimit('family', subscription)).toBe(7);
    expect(billingPlanItem(subscription)).toBe(base);
    addon.price.unit_amount = 298;
    expect(studySeatLimit('family', subscription)).toBe(5);
    expect(studySeatLimit('group', subscription)).toBe(50);
  } finally {
    if (old === undefined) delete process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID;
    else process.env.STRIPE_FAMILY_EXTRA_MEMBER_PRICE_ID = old;
  }
});
test('publishes only free; retired historical offers are never publishable', () => {
  expect(MONTHLY_PLAN_CENTS).toEqual({ legacy_sower: 333, covenant_sower: 777 });
  expect(isPublishedPlan({ id: 'free', price: 0 })).toBe(true);
  const tier = { id: 'covenant_sower_monthly', price: 7.77, currency: 'usd', interval: 'month' };
  expect(isPublishedPlan(tier)).toBe(false);
  expect(isPublishedPlan({ ...tier, id: 'legacy_sower_monthly', price: 3.33 })).toBe(false);
  expect(isPublishedPlan({ ...tier, price: 7.78 })).toBe(false);
  expect(isPublishedPlan({ ...tier, interval: 'year' })).toBe(false);
  expect(isPublishedPlan({ ...tier, isActive: false })).toBe(false);
});

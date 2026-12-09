/** New purchases are monthly only. Historical yearly billing remains readable. */
export const STUDY_PLANS = {
  individual: { price: 1000, includedMembers: 1 },
  family: { price: 2900, includedMembers: 5, extraPrice: 499 },
  group: { price: 5900, includedMembers: 50, extraPrice: 299 },
};

export const MAX_EXTRA_MEMBERS = 950;
export const MONTHLY_PLAN_CENTS = { legacy_sower: 333, covenant_sower: 777 };
export const isRetiredSowerTier = tier =>
  typeof tier === 'string' && Object.hasOwn(MONTHLY_PLAN_CENTS, tier.replace(/_monthly$/, ''));
export const STUDY_TIER_ORDER = { individual_monthly: 2, family_monthly: 2, group_monthly: 2 };
export const studyPlan = tier => typeof tier === 'string' && Object.hasOwn(STUDY_PLANS, tier) ? STUDY_PLANS[tier] : null;
export const basePriceKey = tier => `STRIPE_${tier.toUpperCase()}_MONTHLY_PRICE_ID`;
export const extraPriceKey = tier => `STRIPE_${tier.toUpperCase()}_EXTRA_MEMBER_PRICE_ID`;
export const extraPriceId = tier => process.env[extraPriceKey(tier)];
export function billingPlanItem(subscription) {
  const addOnIds = Object.keys(STUDY_PLANS).map(extraPriceId).filter(Boolean);
  return subscription.items?.data?.find(item => !addOnIds.includes(item.price?.id));
}

export const matchesStudyPrice = (price, cents) => Number.isInteger(cents) && price?.active === true &&
  price.currency === 'usd' && price.unit_amount === cents &&
  price.recurring?.interval === 'month' && price.recurring.interval_count === 1 &&
  price.recurring.usage_type === 'licensed';

export function studySeatLimit(tier, subscription) {
  const plan = studyPlan(tier);
  if (!plan) return 0;
  const priceId = extraPriceId(tier);
  const matching = (subscription.items?.data ?? []).filter(item => priceId && item.price?.id === priceId);
  const extra = matching.length === 1 && matchesStudyPrice(matching[0].price, plan.extraPrice) &&
    Number.isInteger(matching[0].quantity) ? matching[0].quantity : 0;
  return plan.includedMembers + Math.max(0, Math.min(MAX_EXTRA_MEMBERS, extra));
}
export const isPublishedPlan = tier => tier.id === 'free' || (
  !isRetiredSowerTier(tier.id) && tier.isActive !== false && tier.interval === 'month' && tier.currency?.toLowerCase() === 'usd'
  && Math.round(Number(tier.price) * 100) === MONTHLY_PLAN_CENTS[tier.id.replace(/_monthly$/, '')]
);

/** Money is integer cents; annual base and seat prices receive 15% off. */
import { stripeValue } from './stripeEnvironment.js';
export const STUDY_PLANS = {
  individual: { price: 1000, includedMembers: 1 },
  family: { price: 2900, includedMembers: 5, extraPrice: 499 },
  group: { price: 5900, includedMembers: 50, extraPrice: 299 },
};

export const MAX_EXTRA_MEMBERS = 950;
export const MONTHLY_PLAN_CENTS = { legacy_sower: 333, covenant_sower: 777 };
export const isRetiredSowerTier = tier =>
  typeof tier === 'string' && Object.hasOwn(MONTHLY_PLAN_CENTS, tier.replace(/_monthly$/, ''));
export const STUDY_TIER_ORDER = { individual_monthly: 2, family_monthly: 2, group_monthly: 2, individual: 2, family: 2, group: 2 };
export const annualCents = cents => Math.round(cents * 12 * 85 / 100);
export const tierInterval = tier => String(tier).endsWith('_monthly') ? 'month' : 'year';
export const studyTierId = (tier, interval) => interval === 'month' ? `${tier}_monthly` : tier;
export const studyPlan = (tier, interval = 'month') => {
  if (typeof tier !== 'string' || !Object.hasOwn(STUDY_PLANS, tier) || !['month', 'year'].includes(interval)) return null;
  const plan = STUDY_PLANS[tier];
  return interval === 'month' ? plan : {
    ...plan, price: annualCents(plan.price),
    ...(plan.extraPrice && { extraPrice: annualCents(plan.extraPrice) }),
  };
};
export const basePriceKey = (tier, interval = 'month') => `STRIPE_${tier.toUpperCase()}_${interval === 'year' ? 'YEARLY' : 'MONTHLY'}_PRICE_ID`;
export const extraPriceKey = (tier, interval = 'month') => `STRIPE_${tier.toUpperCase()}_EXTRA_MEMBER${interval === 'year' ? '_YEARLY' : ''}_PRICE_ID`;
export const extraPriceId = (tier, interval = 'month') => stripeValue(extraPriceKey(tier, interval));
export function billingPlanItem(subscription) {
  const addOnIds = Object.keys(STUDY_PLANS).flatMap(tier => ['month', 'year'].map(interval => extraPriceId(tier, interval))).filter(Boolean);
  return subscription.items?.data?.find(item => !addOnIds.includes(item.price?.id));
}

export const matchesStudyPrice = (price, cents, interval = 'month') => ['month', 'year'].includes(interval) && Number.isInteger(cents) && price?.active === true &&
  price.currency === 'usd' && price.unit_amount === cents &&
  price.recurring?.interval === interval && price.recurring.interval_count === 1 &&
  price.recurring.usage_type === 'licensed';

export function studySeatLimit(tier, subscription) {
  const interval = billingPlanItem(subscription)?.price?.recurring?.interval ?? 'month';
  const plan = studyPlan(tier, interval);
  if (!plan) return 0;
  const priceId = extraPriceId(tier, interval);
  const matching = (subscription.items?.data ?? []).filter(item => priceId && item.price?.id === priceId);
  const extra = matching.length === 1 && matchesStudyPrice(matching[0].price, plan.extraPrice, interval) &&
    Number.isInteger(matching[0].quantity) ? matching[0].quantity : 0;
  return plan.includedMembers + Math.max(0, Math.min(MAX_EXTRA_MEMBERS, extra));
}
export const isPublishedPlan = tier => tier.id === 'free' || (
  !isRetiredSowerTier(tier.id) && tier.isActive !== false && tier.interval === 'month' && tier.currency?.toLowerCase() === 'usd'
  && Math.round(Number(tier.price) * 100) === MONTHLY_PLAN_CENTS[tier.id.replace(/_monthly$/, '')]
);

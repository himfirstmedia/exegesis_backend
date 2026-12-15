import Stripe from "stripe";
import { delinquent, recordRenewalFailure } from './renewalFailure.js';
import { prisma } from "../../config/db.js";
import { isOriginAllowed } from "../../config/corsOrigins.js";
import { formatApiResponse } from "../../utils/helpers.js";
import { normalizeLanguage, translateMany } from "../../utils/translator.js";
import {
  MAX_EXTRA_MEMBERS, MONTHLY_PLAN_CENTS, STUDY_PLANS, STUDY_TIER_ORDER, basePriceKey, extraPriceId,
  billingPlanItem, isPublishedPlan, isRetiredSowerTier, matchesStudyPrice, studyPlan, studySeatLimit, studyTierId, tierInterval,
} from './planPolicy.js';
import { verifiedMonthlyPrice } from './monthlyPrice.js';
import { hasScopedStripeValue, stripeValue } from './stripeEnvironment.js';
import { getSeatEntitlement, reservedSeatFilter } from './seats.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 10000 });
const FRONTEND_URL =
  process.env.FRONTEND_URL || "https://app.exegesisproject.org";

// Deep link scheme for the mobile app — Stripe redirects back into the app after payment.
// Falls back to the web URL for web clients.
const APP_SCHEME = process.env.APP_DEEP_LINK_SCHEME || "exegesis://";

const isWebRequest = (req) => {
  const origin = req.headers?.origin || req.headers?.referer || "";
  return origin.startsWith("http://") || origin.startsWith("https://");
};

const browserReturnOrigin = (req) => {
  if (process.env.NODE_ENV === "development") {
    const origin = req.headers?.origin;
    if (typeof origin === "string" && /^http:\/\/localhost:\d+$/.test(origin) && isOriginAllowed(origin)) return origin;
  }
  return FRONTEND_URL;
};

// Join a base with a path without duplicating slashes. Stripe rejects URLs
// such as "exegesis:///sower" (triple slash) with a url_invalid error, so the
// path's leading slashes must be stripped before appending to the base. A base
// that already ends in "/" (e.g. the "exegesis://" scheme) must not get an
// extra slash, otherwise the deep link becomes invalid.
const joinUrl = (base, path) => {
  const cleanPath = String(path || "").replace(/^\/+/, "");
  return base.endsWith("/") ? `${base}${cleanPath}` : `${base}/${cleanPath}`;
};

const redirectUrl = (req, path, status) => {
  const separator = path.includes("?") ? "&" : "?";
  const base = isWebRequest(req) ? joinUrl(browserReturnOrigin(req), path) : joinUrl(APP_SCHEME, path);
  return `${base}${separator}subscription=${status}`;
};

const returnUrl = (req, path) =>
  isWebRequest(req) ? joinUrl(browserReturnOrigin(req), path) : joinUrl(APP_SCHEME, path);

// ─── Tier ordering ────────────────────────────────────────────────────────────

const TIER_ORDER = {
  free: 0,
  legacy_sower_monthly: 1,
  legacy_sower: 1,
  covenant_sower_monthly: 2,
  covenant_sower: 2,
  ...STUDY_TIER_ORDER,
};

const BASE_TIER = (tierId) => tierId.replace(/_monthly$/, "");

const getSubscriptionPeriodEnd = (subscription) => {
  const periodEnd =
    subscription.current_period_end ??
    billingPlanItem(subscription)?.current_period_end;
  return periodEnd != null && isFinite(periodEnd)
    ? new Date(periodEnd * 1000)
    : null;
};

const ACCESS_STATUSES = new Set(["active", "trialing"]);
const BILLING_STATUSES = new Set([...ACCESS_STATUSES, "past_due", "unpaid", "paused"]);
const belongsToUser = (subscription, userId) =>
  !subscription.metadata?.userId || subscription.metadata.userId === userId;
const subscriptionCustomerId = subscription =>
  typeof subscription.customer === "object" ? subscription.customer?.id : subscription.customer;

const MONTHLY_PRICE_ENV = {
  legacy_sower: "STRIPE_LEGACY_SOWER_MONTHLY_PRICE_ID",
  covenant_sower: "STRIPE_COVENANT_SOWER_MONTHLY_PRICE_ID",
  ...Object.fromEntries(Object.keys(STUDY_PLANS).map(tier => [tier, basePriceKey(tier)])),
};

const YEARLY_PRICE_ENV = {
  ...Object.fromEntries(Object.keys(STUDY_PLANS).map(tier => [tier, basePriceKey(tier, 'year')])),
  legacy_sower: "STRIPE_LEGACY_SOWER_PRICE_ID",
  covenant_sower: "STRIPE_COVENANT_SOWER_PRICE_ID",
};

// ─── Resolve price ID ─────────────────────────────────────────────────────────

const getPriceId = async (tier, interval) => {
  if (!['month', 'year'].includes(interval)) return null;
  // 1. Try DB first (stripePriceId from SubscriptionTier table)
  const tierId = interval === "month" ? `${tier}_monthly` : tier;
  const tierRecord = await prisma.subscriptionTier.findUnique({
    where: { id: tierId },
  });
  if (tierRecord?.isActive === false) return null;
  const envKey =
    interval === "month" ? MONTHLY_PRICE_ENV[tier] : YEARLY_PRICE_ENV[tier];
  // Mode-specific mappings must win over price IDs saved for the old account.
  if (hasScopedStripeValue(envKey)) return stripeValue(envKey) || null;
  if (tierRecord?.stripePriceId) return tierRecord.stripePriceId;

  // 2. Fallback to env var map
  return envKey ? stripeValue(envKey) : null;
};

async function verifiedStudyPrices(tier, interval = 'month') {
  const plan = studyPlan(tier, interval);
  if (!plan) return null;
  const baseId = await getPriceId(tier, interval);
  const extraId = plan.extraPrice && extraPriceId(tier, interval);
  if (!baseId || (plan.extraPrice && !extraId)) return null;
  const [base, extra] = await Promise.all([
    stripe.prices.retrieve(baseId, { expand: ['product'] }),
    extraId ? stripe.prices.retrieve(extraId, { expand: ['product'] }) : null,
  ]);
  const activeProduct = price => price?.product?.active === true && !price.product.deleted;
  if (!matchesStudyPrice(base, plan.price, interval) || !activeProduct(base) ||
      (extraId && (!matchesStudyPrice(extra, plan.extraPrice, interval) || !activeProduct(extra))) ||
      (interval === 'year' && (base.product.metadata?.tierId?.replace(/_monthly$/, '') !== tier ||
        (extra && extra.product.metadata?.exegesisStudyPlan !== tier)))) return null;
  return { base, extra };
}

export const listStudyPlans = async (_req, res) => {
  const catalogue = async interval => Promise.all(Object.keys(STUDY_PLANS).map(async id => {
    const prices = await verifiedStudyPrices(id, interval).catch(() => null);
    return { id, ...studyPlan(id, interval), interval, currency: 'usd', checkoutAvailable: !!prices };
  }));
  const [plans, annualPlans] = await Promise.all([catalogue('month'), catalogue('year')]);
  return res.json(formatApiResponse({ status: 200, data: { plans, annualPlans, maxExtraMembers: MAX_EXTRA_MEMBERS } }));
};

export const changeAdditionalMembers = async (req, res, next) => {
  const { extraMembers } = req.body ?? {};
  if (!Number.isInteger(extraMembers) || extraMembers < 0 || extraMembers > MAX_EXTRA_MEMBERS) {
    return res.status(400).json(formatApiResponse({ status: 400, message: 'Invalid additional member count' }));
  }
  try {
    const result = await prisma.$transaction(async tx => {
      const id = req.user.id;
      await tx.$queryRaw`SELECT id FROM system_users WHERE id = ${id} FOR UPDATE`;
      const owner = await tx.systemUser.findUnique({ where: { id } });
      const tier = owner && BASE_TIER(owner.subscriptionTier);
      const interval = tierInterval(owner?.subscriptionTier);
      const plan = studyPlan(tier, interval);
      if (!plan?.extraPrice || owner.accountStatus !== 'active' || !owner.stripeSubscriptionId) {
        return { status: 403, message: 'Only the Family or Group plan owner can change additional members' };
      }
      const limit = plan.includedMembers + extraMembers;
      if (await tx.subscriptionSeat.count({
        where: { ownerId: id, subscriptionId: owner.stripeSubscriptionId, ...reservedSeatFilter() },
      }) >= limit) {
        return { status: 409, message: 'Remove members or pending invitations before reducing the seat count' };
      }
      const prices = await verifiedStudyPrices(tier, interval);
      if (!prices) return { status: 409, message: 'Plan pricing is being updated. Please try again later.' };
    const subscription = await stripe.subscriptions.retrieve(owner.stripeSubscriptionId, { expand: ['latest_invoice'] });
      if (!ACCESS_STATUSES.has(subscription.status) || !belongsToUser(subscription, id) ||
          subscriptionCustomerId(subscription) !== owner.stripeCustomerId ||
          billingPlanItem(subscription)?.price?.id !== prices.base.id) {
        return { status: 409, message: 'Manage the existing subscription in the billing portal' };
      }
    if (subscription.pending_update) {
      return {
        status: 409,
        message: 'A billing change is awaiting payment',
        data: { url: subscription.latest_invoice?.hosted_invoice_url },
      };
    }
      const extra = subscription.items.data.find(item => item.price.id === prices.extra.id);
      const previous = extra?.quantity ?? 0;
      if (extraMembers === previous) return { status: 200, data: { limit } };
      const updated = await stripe.subscriptions.update(subscription.id, {
        items: extra ? [{ id: extra.id, ...(extraMembers ? { quantity: extraMembers } : { deleted: true }) }]
          : [{ price: prices.extra.id, quantity: extraMembers }],
        proration_behavior: extraMembers > previous ? 'always_invoice' : 'create_prorations',
        payment_behavior: 'pending_if_incomplete',
        expand: ['latest_invoice'],
      });
      if (updated.pending_update) {
        const url = updated.latest_invoice?.hosted_invoice_url;
        return { status: 409, message: 'Complete payment to activate the additional seats', data: { url } };
      }
      const seatLimit = studySeatLimit(tier, updated);
      await tx.systemUser.update({ where: { id }, data: { subscriptionSeatLimit: seatLimit } });
      return { status: 200, data: { limit: seatLimit } };
    }, { timeout: 30000 });
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    next(error);
  }
};

// ─── Get or create Stripe customer (dedup) ────────────────────────────────────

const getOrCreateStripeCustomer = async (user) => {
  // If user already has a Stripe customer ID, reuse it
  if (user.stripeCustomerId) {
    try {
      const existing = await stripe.customers.retrieve(user.stripeCustomerId);
      if (!existing.deleted) return existing.id;
    } catch (error) {
      if (error.code !== "resource_missing") throw error;
    }
  }

  // Search Stripe by email to avoid duplicate customers
  const list = await stripe.customers.list({ email: user.email, limit: 5 });
  for (const candidate of list.data) {
    if (candidate.metadata?.userId && candidate.metadata.userId !== user.id) continue;
    const linkedUser = await prisma.systemUser.findUnique({
      where: { stripeCustomerId: candidate.id }, select: { id: true },
    });
    if (linkedUser && linkedUser.id !== user.id) continue;
    const customerId = candidate.id;
    // Store it so we never look this up again
    await prisma.systemUser.update({
      where: { id: user.id },
      data: { stripeCustomerId: customerId },
    });
    return customerId;
  }

  // Create fresh customer
  const customer = await stripe.customers.create({
    email: user.email,
    name: `${user.firstName} ${user.lastName}`.trim(),
    metadata: { userId: user.id },
  }, { idempotencyKey: `exegesis_customer_${user.id}_${user.stripeCustomerId ?? 'new'}` });
  await prisma.systemUser.update({
    where: { id: user.id },
    data: { stripeCustomerId: customer.id },
  });
  return customer.id;
};

const getActiveStripeSubscription = async (customerId, userId) => {
  const subscriptions = await stripe.subscriptions.list({
    customer: customerId,
    status: "all",
    limit: 100,
  });

  return subscriptions.data.find((subscription) =>
    BILLING_STATUSES.has(subscription.status) && belongsToUser(subscription, userId),
  );
};

// ─── createCheckoutSession ────────────────────────────────────────────────────

export const createCheckoutSession = async (req, res) => {
  try {
    const { tier, interval, extraMembers = 0, returnTo } = req.body;
    const userId = req.user.id;
    if (interval !== undefined && !['month', 'year'].includes(interval)) {
      return res.status(400).json(formatApiResponse({ status: 400, message: 'Invalid billing interval' }));
    }
    const billingInterval = interval ?? 'month';
    if (billingInterval === 'year' && !studyPlan(tier)) {
      return res.status(400).json(formatApiResponse({ status: 400, message: 'Invalid billing interval' }));
    }

    if (typeof tier !== 'string' || (!Object.hasOwn(MONTHLY_PLAN_CENTS, tier) && !studyPlan(tier))) {
      return res.status(400).json(
        formatApiResponse({
          status: 400,
          message: "Invalid subscription plan",
        }),
      );
    }
    const plan = studyPlan(tier, billingInterval);
    if (!Number.isInteger(extraMembers) || extraMembers < 0 || extraMembers > MAX_EXTRA_MEMBERS ||
        (extraMembers > 0 && !plan?.extraPrice)) {
      return res.status(400).json(formatApiResponse({ status: 400, message: 'Invalid additional member count' }));
    }

    const user = await prisma.systemUser.findUnique({ where: { id: userId } });
    if (!user) {
      return res
        .status(404)
        .json(formatApiResponse({ status: 404, message: "User not found" }));
    }

    const studyPrices = plan ? await verifiedStudyPrices(tier, billingInterval).catch(() => null) : null;
    if (plan && !studyPrices) {
      return res.status(409).json(formatApiResponse({ status: 409, message: 'Plan pricing is being updated. Please try again later.' }));
    }
    let priceId = studyPrices?.base.id ?? await getPriceId(tier, billingInterval);
    if (!priceId) {
      return res.status(500).json(
        formatApiResponse({
          status: 500,
          message: "Stripe price ID not configured for this plan",
        }),
      );
    }

    // Never charge a rounded/different price from the advertised monthly plan.
    const checkoutPrice = studyPrices?.base ?? await verifiedMonthlyPrice(stripe, tier, priceId);
    if (!checkoutPrice) {
      return res.status(409).json(formatApiResponse({ status: 409, message: 'Plan pricing is being updated. Please try again later.' }));
    }
    priceId = checkoutPrice.id;

    // ── Reuse or create Stripe customer (no duplicates) ──────────────────
    const customerId = await getOrCreateStripeCustomer(user);

    // Update the existing Stripe subscription in place. Creating another
    // Checkout subscription here would leave one user paying for two plans.
    let currentSubscription;
    if (user.stripeSubscriptionId) {
      try {
        currentSubscription = await stripe.subscriptions.retrieve(user.stripeSubscriptionId);
      } catch (error) {
        if (error.code !== "resource_missing") throw error;
      }
    }
    if (!currentSubscription || !BILLING_STATUSES.has(currentSubscription.status) ||
        !belongsToUser(currentSubscription, userId) ||
        (subscriptionCustomerId(currentSubscription) && subscriptionCustomerId(currentSubscription) !== customerId)) {
      currentSubscription = await getActiveStripeSubscription(customerId, userId);
    }

    if (
      currentSubscription &&
      BILLING_STATUSES.has(currentSubscription.status)
    ) {
      if (!ACCESS_STATUSES.has(currentSubscription.status)) {
        return res.status(409).json(formatApiResponse({
          status: 409,
          message: "There is an existing subscription that needs attention in the billing portal.",
          data: { reason: "billing_action_required" },
        }));
      }
      const currentItem = billingPlanItem(currentSubscription);
      if (!currentItem?.id) {
        return res.status(409).json(
          formatApiResponse({
            status: 409,
            message: "Active subscription has no billable plan item",
          }),
        );
      }

      if (currentItem.price?.id === priceId) {
        const periodEnd = getSubscriptionPeriodEnd(currentSubscription);
        if (periodEnd && periodEnd > new Date()) {
          await prisma.systemUser.update({
            where: { id: userId },
            data: {
              subscriptionTier: studyTierId(tier, billingInterval),
              stripeCustomerId: customerId,
              stripeSubscriptionId: currentSubscription.id,
              failedRenewalInvoiceId: null,
              accessExpiresAt: periodEnd,
              ...(plan && { subscriptionSeatLimit: studySeatLimit(tier, currentSubscription) }),
            },
          });
        }
        return res.status(409).json(
          formatApiResponse({
            status: 409,
            message: "You already have an active subscription to this plan",
            data: { reason: "already_subscribed" },
          }),
        );
      }

      const currentTier = await resolveTierFromPriceId(currentItem.price?.id, currentItem.price?.recurring?.interval);
      if (!currentTier || plan || studyPlan(BASE_TIER(currentTier)) || TIER_ORDER[tier] < TIER_ORDER[currentTier]) {
        return res.status(409).json(formatApiResponse({
          status: 409,
          message: "Please change your current subscription through the billing portal.",
          data: { reason: "billing_action_required" },
        }));
      }

      await stripe.subscriptions.update(currentSubscription.id, {
        items: [{ id: currentItem.id, price: priceId }],
        proration_behavior: "create_prorations",
        metadata: { userId, tier, interval: billingInterval },
      });

      return res.json(
        formatApiResponse({
          status: 200,
          message: "Subscription updated",
          data: {
            url: redirectUrl(req, "/sower", "upgraded"),
            upgraded: true,
          },
        }),
      );
    }

    if (tier === "legacy_sower") {
      const count = await prisma.systemUser.count({
        where: { subscriptionTier: { startsWith: "legacy_sower" } },
      });
      if (count >= 1000) {
        return res.status(400).json(formatApiResponse({
          status: 400, message: "Legacy Sower slots are full (1,000/1,000 claimed)",
        }));
      }
    }

    // ── New subscription: create a Checkout session tied to the customer ─
    const checkoutPath = plan && isWebRequest(req) && returnTo !== "/sower" ? "/plans" : "/sower";
    const sessionParams = {
      mode: "subscription",
      ...(plan && { payment_method_types: ['card'] }),
      customer: customerId, // ← reuse existing customer, no duplicate
      line_items: [
        { price: priceId, quantity: 1 },
        ...(extraMembers ? [{ price: studyPrices.extra.id, quantity: extraMembers }] : []),
      ],
      client_reference_id: userId,
      metadata: { userId, tier, interval: billingInterval, ...(plan && { extraMembers: String(extraMembers) }) },
      success_url: redirectUrl(req, checkoutPath, "success"),
      cancel_url: redirectUrl(req, checkoutPath, "cancelled"),
      allow_promotion_codes: true,
      subscription_data: {
        metadata: { userId, tier, interval: billingInterval },
      },
    };
    const session = plan ? await prisma.$transaction(async tx => {
      // Serialize open Checkout sessions for this account across API replicas.
      await tx.$queryRaw`SELECT id FROM system_users WHERE id = ${userId} FOR UPDATE`;
      if (await getActiveStripeSubscription(customerId, userId)) return null;
      const open = await stripe.checkout.sessions.list({ customer: customerId, status: 'open', limit: 100 });
      const matching = open.data.find(item => item.metadata?.userId === userId &&
        item.metadata.tier === tier && (item.metadata.interval ?? 'month') === billingInterval && item.metadata.extraMembers === String(extraMembers) &&
        item.success_url === sessionParams.success_url && item.cancel_url === sessionParams.cancel_url);
      if (matching?.url) return matching;
      for (const item of open.data) {
        if (item.metadata?.userId === userId && (studyPlan(item.metadata.tier) || isRetiredSowerTier(item.metadata.tier))) {
          await stripe.checkout.sessions.expire(item.id);
        }
      }
      return stripe.checkout.sessions.create(sessionParams);
    }, { timeout: 30000 }) : await stripe.checkout.sessions.create(sessionParams);
    if (!session?.url) {
      return res.status(409).json(formatApiResponse({
        status: 409, message: 'Please manage the existing subscription in the billing portal.',
        data: { reason: 'billing_action_required' },
      }));
    }

    return res.json(
      formatApiResponse({
        status: 200,
        message: "Checkout session created",
        data: { url: session.url, upgraded: false },
      }),
    );
  } catch (error) {
    console.error(
      "[SubscriptionController] createCheckoutSession error:",
      error,
    );
    return res.status(500).json(
      formatApiResponse({
        status: 500,
        message: "Failed to create checkout session",
      }),
    );
  }
};

// ─── createPortalSession ──────────────────────────────────────────────────────

export const createPortalSession = async (req, res) => {
  try {
    const user = await prisma.systemUser.findUnique({
      where: { id: req.user.id },
    });

    if (!user?.stripeCustomerId) {
      return res.status(400).json(
        formatApiResponse({
          status: 400,
          message: "No active subscription found",
        }),
      );
    }

    const session = await stripe.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: returnUrl(req, isWebRequest(req) ? "/plans" : "/sower"),
    });

    return res.json(
      formatApiResponse({
        status: 200,
        message: "Portal session created",
        data: { url: session.url },
      }),
    );
  } catch (error) {
    console.error("[SubscriptionController] createPortalSession error:", error);
    return res.status(500).json(
      formatApiResponse({
        status: 500,
        message: "Failed to create portal session",
      }),
    );
  }
};

// ─── Hardcoded fallback (used when both Stripe and DB are unreachable) ────

const FALLBACK_TIERS = [
  {
    id: "free",
    name: "Free",
    price: 0,
    currency: "usd",
    interval: "none",
    features: ["Bible reading", "Daily verse", "Basic tools"],
    isActive: true,
    sortOrder: 0,
  },
  {
    id: "legacy_sower_monthly",
    name: "Legacy Sower",
    price: 3.33,
    currency: "usd",
    interval: "month",
    features: [
      "In-depth verse explanations",
      "Higher-rate API access",
      "Legacy badge",
    ],
    isActive: true,
    sortOrder: 1,
  },
  {
    id: "covenant_sower_monthly",
    name: "Covenant Sower",
    price: 7.77,
    currency: "usd",
    interval: "month",
    features: [
      "Everything in Legacy Sower",
      "Priority support",
      "Covenant badge",
    ],
    isActive: true,
    sortOrder: 2,
  },
];

/** Monthly catalogue independent of historical yearly products/prices. */
async function buildMonthlyTiers() {
  const tiers = [FALLBACK_TIERS[0]];
  for (const [baseId, cents] of Object.entries(MONTHLY_PLAN_CENTS)) {
    const id = `${baseId}_monthly`;
    if (isRetiredSowerTier(baseId)) continue;
    const stored = await prisma.subscriptionTier.findUnique({ where: { id } });
    if (stored?.isActive === false) continue;
    const envKey = MONTHLY_PRICE_ENV[baseId];
    const priceId = hasScopedStripeValue(envKey) ? stripeValue(envKey) : stored?.stripePriceId || stripeValue(envKey);
    if (!priceId) continue;
    try {
      const price = await verifiedMonthlyPrice(stripe, baseId, priceId);
      if (!price) continue;
      const product = price.product;
      if (!price.active || price.unit_amount !== cents || price.currency !== 'usd' ||
          price.recurring?.interval !== 'month' || price.recurring?.interval_count !== 1 ||
          !product || typeof product === 'string' || product.deleted || !product.active) continue;
      let features = stored?.features || FALLBACK_TIERS.find(tier => tier.id === id)?.features || [];
      try { if (product.metadata?.features) features = JSON.parse(product.metadata.features); } catch { /* reviewed defaults */ }
      tiers.push({ ...stored, id, name: product.name, description: product.description || '',
        price: cents / 100, currency: 'usd', interval: 'month', isActive: true,
        features: Array.isArray(features) ? features.filter(item => typeof item === 'string' && !/\b(?:lab|strong.s|ledger)\b/i.test(item)) : [],
        stripePriceId: price.id, stripeProductId: product.id,
        sortOrder: baseId === 'legacy_sower' ? 1 : 2 });
    } catch (error) { console.warn('[Subscription] Monthly price unavailable:', id, error.type || error.message); }
  }
  return tiers.length > 1 ? tiers : [];
}

// ─── listTiers ────────────────────────────────────────────────────────────────

const translateTierFields = async (tiers, lang) => {
  if (lang.toLowerCase() === "en") return tiers;

  const translatedTiers = tiers.map((tier) => ({
    ...tier,
    ...(Array.isArray(tier.features) && { features: [...tier.features] }),
  }));
  const entries = [];

  translatedTiers.forEach((tier) => {
    if (typeof tier.name === "string") {
      entries.push({
        value: tier.name,
        set: (value) => {
          tier.name = value;
        },
      });
    }
    if (typeof tier.description === "string") {
      entries.push({
        value: tier.description,
        set: (value) => {
          tier.description = value;
        },
      });
    }
    if (Array.isArray(tier.features)) {
      tier.features.forEach((feature, index) => {
        if (typeof feature === "string") {
          entries.push({
            value: feature,
            set: (value) => {
              tier.features[index] = value;
            },
          });
        }
      });
    }
  });

  if (entries.length === 0) return translatedTiers;

  try {
    const translations = await translateMany(
      entries.map(({ value }) => value),
      lang,
    );
    entries.forEach((entry, index) => {
      if (typeof translations[index] === "string")
        entry.set(translations[index]);
    });
    return translatedTiers;
  } catch (error) {
    console.warn(
      `[SubscriptionController] Tier translation to ${lang} failed:`,
      error.message,
    );
    return tiers;
  }
};

export const listTiers = async (req, res) => {
  const lang = normalizeLanguage(req.body?.lang ?? req.query?.lang ?? "en");

  try {
    // The historical Legacy/Covenant Stripe prices may remain active for
    // billing-history reconciliation, but they are not a publishable catalogue.
    // Expose only Free Reader and the verified Individual/Family/Group plans.
    const studyPlanTiers = await Promise.all(Object.keys(STUDY_PLANS).flatMap(id => ['month', 'year'].map(async interval => {
      const plan = studyPlan(id, interval);
      const prices = await verifiedStudyPrices(id, interval).catch(() => null);
      if (!prices) return [];
      const name = id[0].toUpperCase() + id.slice(1);
      const common = {
        currency: 'usd', interval, isActive: true,
        sortOrder: id === 'individual' ? 1 : id === 'family' ? 2 : 3,
        checkoutAvailable: false, source: 'stripe',
      };
      return [{
        ...common, id: studyTierId(id, interval), name, description: '', price: plan.price / 100,
        features: ['Bible Reading', 'Verse Explanations and Word Studies', 'Bible Reading Plans', 'Daily Verses and Devotionals', 'Journaling and Reflection'],
        stripePriceId: prices.base.id,
        stripeProductId: typeof prices.base.product === 'object' ? prices.base.product.id : prices.base.product,
      }];
    })));
    const publishedStudyTiers = studyPlanTiers.flat();
    if (publishedStudyTiers.length > 0) {
      const free = FALLBACK_TIERS.find(tier => tier.id === 'free');
      const tiers = await translateTierFields([free, ...publishedStudyTiers], lang);
      return res.json(formatApiResponse({
        status: 200,
        message: 'Tiers retrieved',
        data: { tiers: tiers.map(tier => ({ ...tier, checkoutAvailable: false, source: tier.id === 'free' ? 'fallback' : 'stripe' })) },
      }));
    }

    // 2. Fallback to DB
    let tiers = await prisma.subscriptionTier.findMany({
      orderBy: { sortOrder: "asc" },
    });
    tiers = (tiers || []).filter(tier => !studyPlan(BASE_TIER(tier.id)) && isPublishedPlan(tier));
    if (tiers && tiers.length > 0) {
      tiers = await translateTierFields(tiers, lang);
      return res.json(
        formatApiResponse({
          status: 200,
          message: "Tiers retrieved",
          data: { tiers: tiers.map(tier => ({ ...tier, checkoutAvailable: false, source: 'database' })) },
        }),
      );
    }

    // 3. Last resort — historical fallbacks are intentionally not published.
    tiers = await translateTierFields(FALLBACK_TIERS.filter(isPublishedPlan), lang);
    return res.json(
      formatApiResponse({
        status: 200,
        message: "Tiers retrieved (fallback)",
         data: { tiers: tiers.map(tier => ({ ...tier, checkoutAvailable: false, source: 'fallback' })) },
      }),
    );
  } catch (error) {
    console.error("[SubscriptionController] listTiers error:", error);
    const tiers = await translateTierFields(FALLBACK_TIERS.filter(isPublishedPlan), lang);
    return res.json(
      formatApiResponse({
        status: 200,
        message: "Tiers retrieved (fallback)",
         data: { tiers: tiers.map(tier => ({ ...tier, checkoutAvailable: false, source: 'fallback' })) },
      }),
    );
  }
};

// ─── Resolve a Stripe price ID to an internal tier ID ─────────────────────────

const resolveTierFromPriceId = async (priceId, interval) => {
  if (!priceId) return null;

  const tier = await prisma.subscriptionTier.findFirst({
    where: { stripePriceId: priceId },
  });
  if (tier && (TIER_ORDER[tier.id] ?? 0) > 0) return tier.id;

  const configuredStudyTier = Object.keys(STUDY_PLANS).find(id => ['month', 'year'].includes(interval) && stripeValue(basePriceKey(id, interval)) === priceId);
  if (configuredStudyTier) return studyTierId(configuredStudyTier, interval);
  // Retired yearly subscriptions remain readable for billing history.
  for (const tierId of Object.keys(MONTHLY_PLAN_CENTS)) {
    if (stripeValue(YEARLY_PRICE_ENV[tierId]) === priceId) return tierId;
    if (stripeValue(MONTHLY_PRICE_ENV[tierId]) === priceId) return `${tierId}_monthly`;
  }

  try {
    const price = await stripe.prices.retrieve(priceId, {
      expand: ["product"],
    });
    const product = price.product;
    if (product && typeof product === "object" && !product.deleted) {
      if (product.metadata?.tierId) {
        const base = product.metadata.tierId.replace(/_monthly$/, '');
        if (Object.hasOwn(MONTHLY_PLAN_CENTS, base)) return interval === 'month' ? `${base}_monthly` : base;
      }
      const slug = product.name
        ?.toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "");
      if (slug && Object.hasOwn(MONTHLY_PLAN_CENTS, slug)) return interval === "month" ? `${slug}_monthly` : slug;
    }
  } catch {
    /* non-fatal */
  }

  return null;
};

async function findCustomerEntitlement(customerId, userId, excludedSubscriptionId) {
  const lists = await Promise.all(["active", "trialing"].map(status =>
    stripe.subscriptions.list({ customer: customerId, status, limit: 10 }),
  ));
  let best = null;
  for (const subscription of lists.flatMap(list => list.data)) {
    if (subscription.id === excludedSubscriptionId || !belongsToUser(subscription, userId)) continue;
    const periodEnd = getSubscriptionPeriodEnd(subscription);
    if (!periodEnd || periodEnd <= new Date()) continue;
    const price = billingPlanItem(subscription)?.price;
    const tier = await resolveTierFromPriceId(price?.id, price?.recurring?.interval);
    if (tier && !isRetiredSowerTier(tier) && (!best || TIER_ORDER[tier] > TIER_ORDER[best.subscriptionTier])) {
      best = {
        subscriptionTier: tier,
        stripeCustomerId: customerId,
        stripeSubscriptionId: subscription.id,
        accessExpiresAt: periodEnd,
        ...(studyPlan(BASE_TIER(tier)) && { subscriptionSeatLimit: studySeatLimit(BASE_TIER(tier), subscription) }),
      };
    }
  }
  return best;
}

async function recoverEntitlement(user, account) {
  if (user.stripeCustomerId) {
    try {
      const linked = await findCustomerEntitlement(user.stripeCustomerId, account.id);
      if (linked) return linked;
    } catch (error) {
      if (error.code !== "resource_missing") throw error;
    }
  }
  if (!account.email) return null;
  const customers = await stripe.customers.list({ email: account.email, limit: 5 });
  const matches = await Promise.all(customers.data
    .filter(customer => customer.id !== user.stripeCustomerId &&
      (!customer.metadata?.userId || customer.metadata.userId === account.id))
    .map(async customer => {
      const linkedUser = await prisma.systemUser.findUnique({
        where: { stripeCustomerId: customer.id }, select: { id: true },
      });
      return linkedUser && linkedUser.id !== account.id ? null : findCustomerEntitlement(customer.id, account.id);
    }));
  return matches.filter(Boolean).sort((a, b) => TIER_ORDER[b.subscriptionTier] - TIER_ORDER[a.subscriptionTier])[0] ?? null;
}

// ─── getSubscriptionStatus ────────────────────────────────────────────────────

export const getSubscriptionStatus = async (req, res) => {
  try {
    let user = await prisma.systemUser.findUnique({
      where: { id: req.user.id },
      select: {
        subscriptionTier: true,
        accessExpiresAt: true,
        stripeCustomerId: true,
        stripeSubscriptionId: true,
        failedRenewalInvoiceId: true,
        legacySowerSlot: true,
        accountStatus: true,
        subscriptionSeatLimit: true,
      },
    });

    if (!user) {
      return res
        .status(404)
        .json(formatApiResponse({ status: 404, message: "User not found" }));
    }

    // Recover missed webhooks using the linked customer first. Billing email
    // can differ from the reader's sign-in email.
    if (isRetiredSowerTier(user.subscriptionTier)) {
      user = { ...user, subscriptionTier: "free", accessExpiresAt: null };
    }
    let recovered = false;
    if (
      user.accountStatus !== "deleted" &&
      (user.subscriptionTier === "free" || (user.stripeCustomerId && !user.stripeSubscriptionId))
    ) {
      let timeout;
      try {
        const entitlement = await Promise.race([
          recoverEntitlement(user, req.user),
          new Promise((_, reject) => {
            timeout = setTimeout(() => reject(new Error("Stripe reconciliation timed out")), 12000);
          }),
        ]);
        if (entitlement) {
          if (user.failedRenewalInvoiceId) entitlement.failedRenewalInvoiceId = null;
          await prisma.systemUser.update({ where: { id: req.user.id }, data: entitlement });
          user = { ...user, ...entitlement };
          recovered = true;
        }
      } catch (stripeErr) {
        console.warn(
          "[StripeReconciliation] Failed to sync from Stripe:",
          stripeErr.message,
        );
      } finally {
        clearTimeout(timeout);
      }
    }

    // Verify known paid subscriptions too. Webhooks are the primary sync
    // mechanism, but this repairs missed deliveries when the client asks for
    // status after checkout, renewal, cancellation, or a portal change.
    if (!recovered && user.accountStatus !== "deleted" && user.stripeSubscriptionId && user.subscriptionTier !== "free") {
      try {
        const subscription = await stripe.subscriptions.retrieve(user.stripeSubscriptionId, { expand: ['latest_invoice'] }).catch(error => {
          if (error.code !== "resource_missing") throw error;
          return null;
        });
        let changes;
        const customer = subscription && subscriptionCustomerId(subscription);
        if (subscription && ACCESS_STATUSES.has(subscription.status) && belongsToUser(subscription, req.user.id) &&
            (!customer || !user.stripeCustomerId || customer === user.stripeCustomerId)) {
          const price = billingPlanItem(subscription)?.price;
          const tier = await resolveTierFromPriceId(price?.id, price?.recurring?.interval);
          const periodEnd = getSubscriptionPeriodEnd(subscription);
          if (isRetiredSowerTier(tier)) {
            changes = { subscriptionTier: "free", accessExpiresAt: null, subscriptionSeatLimit: 0 };
          } else if (tier && periodEnd && (user.failedRenewalInvoiceId || tier !== user.subscriptionTier || periodEnd.getTime() !== Number(user.accessExpiresAt))) {
            changes = { subscriptionTier: tier, accessExpiresAt: periodEnd };
          }
          if (tier && studyPlan(BASE_TIER(tier))) {
            const seatLimit = studySeatLimit(BASE_TIER(tier), subscription);
            if (seatLimit !== user.subscriptionSeatLimit) changes = { ...changes, subscriptionSeatLimit: seatLimit };
          }
        } else if (subscription && delinquent(subscription.status) && belongsToUser(subscription, req.user.id) &&
                   customer === user.stripeCustomerId) {
          const failure = await prisma.$transaction(async db => {
            const owner = await db.systemUser.findUnique({ where: { id: req.user.id }, select: {
              id: true, email: true, emailVerified: true, stripeSubscriptionId: true, stripeCustomerId: true,
              failedRenewalInvoiceId: true, accessExpiresAt: true, subscriptionTier: true, accountStatus: true,
            } });
            if (owner?.stripeSubscriptionId !== subscription.id ||
                Number(owner.accessExpiresAt) !== Number(user.accessExpiresAt)) {
              throw new Error('Subscription changed while checking renewal');
            }
            return recordRenewalFailure(db, owner, subscription);
          });
          if (failure) user = { ...user, ...failure };
          else if (user.accessExpiresAt == null || user.accessExpiresAt > new Date()) {
            changes = { accessExpiresAt: new Date() };
          }
        } else {
          // A renewal can have a new subscription ID even when its webhook was missed.
          const replacement = user.stripeCustomerId
            ? await findCustomerEntitlement(user.stripeCustomerId, req.user.id, user.stripeSubscriptionId)
            : null;
          changes = replacement ?? {
            subscriptionTier: "free", stripeSubscriptionId: null, accessExpiresAt: null,
            ...(studyPlan(BASE_TIER(user.subscriptionTier)) && { subscriptionSeatLimit: 0 }),
          };
        }
        if (user.failedRenewalInvoiceId && !delinquent(subscription?.status) && changes) {
          changes.failedRenewalInvoiceId = null;
        }
        if (changes) {
          await prisma.systemUser.update({
            where: { id: req.user.id, stripeSubscriptionId: user.stripeSubscriptionId,
              failedRenewalInvoiceId: user.failedRenewalInvoiceId ?? null, accessExpiresAt: user.accessExpiresAt },
            data: changes,
          });
          user = { ...user, ...changes };
        }
      } catch (stripeErr) {
        console.warn(
          "[StripeReconciliation] Known subscription sync failed:",
          stripeErr.message,
        );
      }
    }

    let tierMeta = null;
    try {
      tierMeta = await prisma.subscriptionTier.findUnique({
        where: { id: user.subscriptionTier },
      });
      const lang = req.body?.lang || req.query?.lang;
      if (tierMeta && lang) [tierMeta] = await translateTierFields([tierMeta], normalizeLanguage(lang));
    } catch {
      /* non-fatal */
    }

    const ownAccessExpired = user.accessExpiresAt != null && new Date(user.accessExpiresAt) <= new Date();
    const membership = user.accountStatus === 'active' && (user.subscriptionTier === 'free' || ownAccessExpired)
      ? await getSeatEntitlement(req.user.id) : null;
    const { failedRenewalInvoiceId, ...status } = user;
    return res.json(
      formatApiResponse({
        status: 200,
        message: "Subscription status retrieved",
        data: { ...status, ...membership, userId: req.user.id, tierMeta, isPlanMember: !!membership,
          renewalGraceUntil: failedRenewalInvoiceId ? user.accessExpiresAt : null },
      }),
    );
  } catch (error) {
    console.error(
      "[SubscriptionController] getSubscriptionStatus error:",
      error,
    );
    // Never attempt a second response if one was already sent (e.g. by a
    // stray res.json inside the reconciliation race) — that itself throws.
    if (res.headersSent) return;
    return res.status(500).json(
      formatApiResponse({
        status: 500,
        message: "Failed to get subscription status",
      }),
    );
  }
};

// ─── handleGetSubscribedUsers (legacy — admin now has its own endpoint) ────────

export const handleGetSubscribedUsers = async (req, res) => {
  try {
    const subscribedUsers = await prisma.systemUser.findMany({
      where: { subscriptionTier: { not: "free" } },
      select: {
        id: true,
        email: true,
        subscriptionTier: true,
        accessExpiresAt: true,
        stripeCustomerId: true,
        legacySowerSlot: true,
      },
    });
    return res.json(
      formatApiResponse({
        status: 200,
        message: "Subscribed users retrieved",
        data: { subscribedUsers },
      }),
    );
  } catch (error) {
    console.error(
      "[SubscriptionController] handleGetSubscribedUsers error:",
      error,
    );
    return res.status(500).json(
      formatApiResponse({
        status: 500,
        message: "Failed to retrieve subscribed users",
      }),
    );
  }
};

import Stripe from "stripe";
import { delinquent, recordRenewalFailure } from './renewalFailure.js';
import { stripeMode, stripeValue } from './stripeEnvironment.js';
import { prisma } from "../../config/db.js";
import { basePriceKey, billingPlanItem, isRetiredSowerTier, matchesStudyPrice, STUDY_PLANS, STUDY_TIER_ORDER, studyPlan, studySeatLimit, studyTierId } from './planPolicy.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 10000 });

export const STRIPE_SUBSCRIPTION_EVENTS = [
  "checkout.session.completed",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "invoice.payment_succeeded",
  "invoice.payment_failed",
];

// ─── Helpers ──────────────────────────────────────────────────────────────────

const TIER_ORDER = {
  free: 0,
  legacy_sower_monthly: 1,
  legacy_sower: 1,
  covenant_sower_monthly: 2,
  covenant_sower: 2,
  ...STUDY_TIER_ORDER,
};

const getSubscriptionPeriodEnd = (subscription) => {
  const periodEnd =
    subscription.current_period_end ??
    billingPlanItem(subscription)?.current_period_end;
  return periodEnd != null && isFinite(periodEnd)
    ? new Date(periodEnd * 1000)
    : null;
};

const getNextLegacySlot = async (db) => {
  const last = await db.systemUser.findFirst({
    where: { legacySowerSlot: { not: null } },
    orderBy: { legacySowerSlot: "desc" },
    select: { legacySowerSlot: true },
  });
  return (last?.legacySowerSlot ?? 0) + 1;
};

const logEvent = (
  db,
  userId,
  eventType,
  tier,
  stripeEventId,
  metadata = {},
) => db.subscriptionEvent.create({
  data: { userId, eventType, tier, stripeEventId, metadata },
});

/**
 * Resolve a Stripe price ID → internal tier ID.
 * 1. Check stripePriceId in SubscriptionTier table.
 * 2. Retrieve the Price from Stripe and check product.metadata.tierId.
 * 3. Slugify product name.
 */
const resolveTierFromPriceId = async (db, priceId, interval) => {
  if (!priceId) return null;

  const tier = await db.subscriptionTier.findFirst({
    where: { stripePriceId: priceId },
  });
  if (tier) return tier.id;
  const configuredStudyTier = Object.keys(STUDY_PLANS).find(id => ['month', 'year'].includes(interval) && stripeValue(basePriceKey(id, interval)) === priceId);
  if (configuredStudyTier) return studyTierId(configuredStudyTier, interval);

  try {
    const price = await stripe.prices.retrieve(priceId, {
      expand: ["product"],
    });
    const product = price.product;
    if (product && typeof product === "object" && !product.deleted) {
      if (product.metadata?.tierId) {
        const base = product.metadata.tierId.replace(/_monthly$/, '');
        return interval === 'month' ? `${base}_monthly` : base;
      }
      const slug = product.name
        ?.toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_|_$/g, "");
      if (slug) return interval === "month" ? `${slug}_monthly` : slug;
    }
  } catch {
    /* non-fatal */
  }

  return null;
};

// ─── Webhook handler ──────────────────────────────────────────────────────────

export const handleStripeWebhook = async (req, res) => {
  const sig = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      stripeValue('STRIPE_WEBHOOK_SECRET'),
    );
  } catch (err) {
    console.error(
      "[StripeWebhook] Signature verification failed:",
      err.message,
    );
    return res.status(400).json({ error: "Invalid signature" });
  }

  const mode = stripeMode();
  if (mode && event.livemode !== (mode === 'LIVE')) {
    return res.status(400).json({ error: "Unexpected Stripe event mode" });
  }

  try {
    return res.json(await applyStripeSubscriptionEvent(event));
  } catch (error) {
    console.error("[StripeWebhook] Error processing event:", error);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
};

// Called only by the signed webhook and the reconciler's authenticated Stripe API client.
export async function applyStripeSubscriptionEvent(event, { reconcile = false } = {}) {
  const data = event.data.object;
  const subscription = data.parent?.subscription_details?.subscription ?? data.subscription ??
    (event.type.startsWith("customer.subscription.") ? data.id : null);
  const subscriptionId = typeof subscription === "object" ? subscription?.id : subscription;
  return prisma.$transaction(async db => {
    // Commit the receipt, subscription access, and history together. A crash
    // or failed write rolls everything back so the same event can be retried.
    const receipt = await db.stripeWebhookReceipt.createMany({
      data: [{ id: event.id, eventType: event.type }],
      skipDuplicates: true,
    });
    if (!receipt.count) return { received: true, duplicate: true };
    // A cancellation must not race fulfillment of the same subscription.
    if (subscriptionId) await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${subscriptionId}, 0))`;
    switch (event.type) {
      // ── New checkout / upgrade checkout completed ────────────────────────
      case "checkout.session.completed": {
        const meta = data.metadata ?? {};
        const userId = meta.userId;
        const tier = meta.tier;
        const billingInterval = meta.interval === "month" ? "month" : "year";
        const upgradeFrom = meta.upgradeFrom ?? null; // set when this was an upgrade checkout
        const customerId = data.customer;
        const newSubscriptionId = subscriptionId;
        if (!["paid", "no_payment_required"].includes(data.payment_status) || !newSubscriptionId) break;

        if (!userId || !tier) {
          console.warn(
            "[StripeWebhook] checkout.session.completed: missing userId or tier in metadata",
          );
          break;
        }
        if (isRetiredSowerTier(tier)) break;

        const user = await db.systemUser.findUnique({
          where: { id: userId },
        });
        if (!user) {
          console.warn(
            `[StripeWebhook] checkout.session.completed: user not found: ${userId}`,
          );
          break;
        }
        // A soft-deleted account must never be re-activated by a late event;
        // its subscription was cancelled and its customer anonymized.
        if (user.accountStatus === "deleted") {
          console.warn(
            `[StripeWebhook] checkout.session.completed: ignoring deleted user ${userId}`,
          );
          break;
        }

        const newTierId =
          billingInterval === "month" ? `${tier}_monthly` : tier;
        const currentOrder = TIER_ORDER[user.subscriptionTier] ?? 0;
        const newOrder = TIER_ORDER[newTierId] ?? 0;

        // Only apply if this is an upgrade or new subscription
        if (newOrder < currentOrder) {
          console.log(
            `[StripeWebhook] checkout.session.completed: ignoring downgrade for user ${userId}`,
          );
          break;
        }

        // Fetch new subscription for accurate period_end
        let periodEnd = null;
        let paidSubscription;
        try {
          paidSubscription = await stripe.subscriptions.retrieve(newSubscriptionId);
          periodEnd = getSubscriptionPeriodEnd(paidSubscription);
        } catch (error) {
          if (studyPlan(tier)) throw error; // retry instead of granting unverified seats
          /* fall back */
        }
        if (studyPlan(tier)) {
          const price = billingPlanItem(paidSubscription)?.price;
          if (!matchesStudyPrice(price, studyPlan(tier, billingInterval)?.price, billingInterval) ||
               await resolveTierFromPriceId(db, price?.id, price?.recurring?.interval) !== newTierId ||
              !['active', 'trialing'].includes(paidSubscription.status) || !periodEnd) break;
        }

        if (!periodEnd) {
          periodEnd =
            billingInterval === "month"
              ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
              : new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
        }

        // If this was an upgrade checkout: cancel the previous subscription at period end
        // so the user isn't double-charged. Do this before updating the DB.
        const oldSubscriptionId = user.stripeSubscriptionId;
        if (reconcile && oldSubscriptionId && oldSubscriptionId !== newSubscriptionId) {
          throw new Error("Checkout conflicts with the currently linked subscription");
        }
        if (
          oldSubscriptionId &&
          oldSubscriptionId !== newSubscriptionId &&
          !upgradeFrom
        ) {
          try {
            await stripe.subscriptions.cancel(newSubscriptionId, {
              prorate: false,
            });
          } catch (cancelErr) {
            console.warn(
              `[StripeWebhook] Could not cancel duplicate subscription ${newSubscriptionId}:`,
              cancelErr.message,
            );
          }

          await logEvent(db, userId, "cancelled", user.subscriptionTier, event.id, {
            duplicateSubscriptionId: newSubscriptionId,
            preservedSubscriptionId: oldSubscriptionId,
          });
          console.warn(
            `[StripeWebhook] Cancelled duplicate subscription ${newSubscriptionId} for user ${userId}`,
          );
          break;
        }

        if (oldSubscriptionId && oldSubscriptionId !== newSubscriptionId) {
          try {
            await stripe.subscriptions.cancel(oldSubscriptionId, {
              prorate: true, // credit unused time back
            });
            console.log(
              `[StripeWebhook] Cancelled old subscription ${oldSubscriptionId} after upgrade`,
            );
          } catch (cancelErr) {
            // Non-fatal: old sub may already be cancelled or in a terminal state
            console.warn(
              `[StripeWebhook] Could not cancel old subscription ${oldSubscriptionId}:`,
              cancelErr.message,
            );
          }
        }

        // Legacy Sower slot — assign only once
        let legacySowerSlot = user.legacySowerSlot;
        if (newTierId.startsWith("legacy_sower") && !legacySowerSlot) {
          legacySowerSlot = await getNextLegacySlot(db);
        }

        await db.systemUser.update({
          where: { id: userId, AND: { stripeSubscriptionId: oldSubscriptionId }, accountStatus: { not: "deleted" } },
          data: {
            subscriptionTier: newTierId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: newSubscriptionId,
            failedRenewalInvoiceId: null,
            accessExpiresAt: periodEnd,
            ...(studyPlan(tier) && { subscriptionSeatLimit: studySeatLimit(tier, paidSubscription) }),
            ...(legacySowerSlot !== user.legacySowerSlot && {
              legacySowerSlot,
            }),
          },
        });

        const eventType =
          user.subscriptionTier === "free" ? "created" : "upgraded";
        await logEvent(db, userId, eventType, newTierId, event.id, {
          previousTier: user.subscriptionTier,
          billingInterval,
          customerId,
          upgradeFrom,
          cancelledOldSub: upgradeFrom ? oldSubscriptionId : null,
        });

        console.log(
          `[StripeWebhook] ${eventType}: user ${userId} → ${newTierId} (${billingInterval})`,
        );
        break;
      }

      // ── Subscription upgraded/switched via portal or API ─────────────────
      case "customer.subscription.updated": {
        const subId = data.id;

        // Find user by subscriptionId or customerId
        let user = await db.systemUser.findUnique({
          where: { stripeSubscriptionId: subId },
        });
        if (!user && data.customer) {
          user = await db.systemUser.findFirst({
            where: {
              stripeCustomerId: String(data.customer),
              accountStatus: { not: "deleted" },
            },
          });
        }

        if (!user) {
          console.warn(
            `[StripeWebhook] customer.subscription.updated: no user found for sub ${subId}`,
          );
          break;
        }
        if (user.accountStatus === "deleted") {
          console.warn(
            `[StripeWebhook] customer.subscription.updated: ignoring deleted user ${user.id}`,
          );
          break;
        }
        if ((user.stripeSubscriptionId && user.stripeSubscriptionId !== subId) ||
            (data.metadata?.userId && data.metadata.userId !== user.id)) break;
        const current = await stripe.subscriptions.retrieve(subId, { expand: ['latest_invoice'] });
        if (delinquent(current.status) && await recordRenewalFailure(db, user, current, event)) break;
        if (!["active", "trialing"].includes(current.status)) {
          if (studyPlan(user.subscriptionTier.replace(/_monthly$/, '')) && user.stripeSubscriptionId === subId) {
            await db.systemUser.updateMany({
              where: { id: user.id, stripeSubscriptionId: subId, accountStatus: { not: "deleted" } },
              data: { accessExpiresAt: new Date(), failedRenewalInvoiceId: null },
            });
          }
          break;
        }

        // Resolve tier from price ID (handles all seeded tiers)
        const isStudy = studyPlan(data.metadata?.tier) || studyPlan(user.subscriptionTier.replace(/_monthly$/, ''));
        const price = billingPlanItem(current)?.price;
        const priceId = price?.id;
        const interval = price?.recurring?.interval;
        const newTierId = await resolveTierFromPriceId(db, priceId, interval);

        if (!newTierId) {
          console.warn(
            `[StripeWebhook] customer.subscription.updated: could not resolve tier from priceId ${priceId}`,
          );
          break;
        }

        if (isRetiredSowerTier(newTierId)) break;
        const periodEnd = getSubscriptionPeriodEnd(current);
        const base = newTierId.replace(/_monthly$/, '');
        if (studyPlan(base) && (!periodEnd || !matchesStudyPrice(price, studyPlan(base, interval)?.price, interval))) break;

        const currentOrder = TIER_ORDER[user.subscriptionTier] ?? 0;
        const newOrder = TIER_ORDER[newTierId] ?? 0;
        const eventType = newOrder >= currentOrder ? "upgraded" : "downgraded";

        // Assign legacy slot if upgrading into legacy tier and not already set
        let legacySowerSlot = user.legacySowerSlot;
        if (newTierId.startsWith("legacy_sower") && !legacySowerSlot) {
          legacySowerSlot = await getNextLegacySlot(db);
        }

        await db.systemUser.update({
          where: { id: user.id, AND: { stripeSubscriptionId: user.stripeSubscriptionId }, accountStatus: { not: "deleted" } },
          data: {
            subscriptionTier: newTierId,
            stripeSubscriptionId: subId,
            failedRenewalInvoiceId: null,
            ...(periodEnd && { accessExpiresAt: periodEnd }),
            ...(isStudy || studyPlan(base) ? { subscriptionSeatLimit: studySeatLimit(base, current) } : {}),
            ...(legacySowerSlot !== user.legacySowerSlot && {
              legacySowerSlot,
            }),
          },
        });

        await logEvent(db, user.id, eventType, newTierId, event.id, {
          previousTier: user.subscriptionTier,
          priceId,
          interval,
        });

        console.log(
          `[StripeWebhook] ${eventType}: user ${user.id} → ${newTierId}`,
        );
        break;
      }

      case "invoice.payment_failed": {
        if (!subscriptionId || data.billing_reason !== 'subscription_cycle') break;
        const user = await db.systemUser.findUnique({ where: { stripeSubscriptionId: subscriptionId } });
        if (!user || user.accountStatus !== 'active') break;
        const current = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] });
        await recordRenewalFailure(db, user, current, event);
        break;
      }

      // ── Payment succeeded (renewal) ───────────────────────────────────────
      case "invoice.payment_succeeded": {
        // Initial access is granted by Checkout, which also verifies the owner and price.
        if (!subscriptionId || data.billing_reason === "subscription_create") break;

        let user = await db.systemUser.findUnique({
          where: { stripeSubscriptionId: subscriptionId },
        });
        const sub = await stripe.subscriptions.retrieve(subscriptionId);
        if (!["active", "trialing"].includes(sub.status)) break;
        if (!user) {
          const customerId = typeof sub.customer === "object" ? sub.customer?.id : sub.customer;
          if (!customerId) break;
          user = await db.systemUser.findFirst({
            where: {
              stripeCustomerId: customerId,
              stripeSubscriptionId: null,
              accountStatus: { not: "deleted" },
            },
          });
          const price = billingPlanItem(sub)?.price;
          if (!user || await resolveTierFromPriceId(db, price?.id, price?.recurring?.interval) !== user.subscriptionTier) break;
        }
        if (user.accountStatus === "deleted" || user.subscriptionTier === "free" || isRetiredSowerTier(user.subscriptionTier)) break;
        const periodEnd = getSubscriptionPeriodEnd(sub);
        if (!periodEnd) throw new Error("Stripe subscription has no period end");
        const base = user.subscriptionTier.replace(/_monthly$/, "");
        await db.systemUser.update({
          where: { id: user.id, AND: { stripeSubscriptionId: user.stripeSubscriptionId }, accountStatus: { not: "deleted" } },
          data: {
            stripeSubscriptionId: subscriptionId,
            failedRenewalInvoiceId: null,
            accessExpiresAt: periodEnd,
            ...(studyPlan(base) && { subscriptionSeatLimit: studySeatLimit(base, sub) }),
          },
        });
        await logEvent(db, user.id, "renewed", user.subscriptionTier, event.id, { periodEnd: periodEnd.toISOString() });
        break;
      }

      // ── Subscription cancelled ─────────────────────────────────────────────
      case "customer.subscription.deleted": {
        const subId = data.id;
        const user = await db.systemUser.findUnique({
          where: { stripeSubscriptionId: subId },
        });

        if (user && user.accountStatus === "deleted") {
          // Already cancelled during account deletion — avoid re-touching.
          break;
        }

        if (user && user.stripeSubscriptionId === subId) {
          await db.systemUser.update({
            where: { id: user.id, stripeSubscriptionId: subId, accountStatus: { not: "deleted" } },
            data: {
              subscriptionTier: "free",
              stripeSubscriptionId: null,
              failedRenewalInvoiceId: null,
              accessExpiresAt: null,
              ...(studyPlan(user.subscriptionTier.replace(/_monthly$/, '')) && { subscriptionSeatLimit: 0 }),
            },
          });
          await logEvent(db, user.id, "cancelled", "free", event.id, {
            previousTier: user.subscriptionTier,
          });
          console.log(`[StripeWebhook] cancelled: user ${user.id} → free`);
        }
        break;
      }

      default:
        // Intentionally ignore unhandled event types
        break;
    }
    return { received: true };
  }, { timeout: 30000 });
}

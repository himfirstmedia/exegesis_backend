import Stripe from "stripe";
import { stripeMode, stripeValue } from './stripeEnvironment.js';
import { prisma } from "../../config/db.js";
import { basePriceKey, billingPlanItem, isRetiredSowerTier, matchesStudyPrice, STUDY_PLANS, STUDY_TIER_ORDER, studyPlan, studySeatLimit, studyTierId } from './planPolicy.js';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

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

const getNextLegacySlot = async () => {
  const last = await prisma.systemUser.findFirst({
    where: { legacySowerSlot: { not: null } },
    orderBy: { legacySowerSlot: "desc" },
    select: { legacySowerSlot: true },
  });
  return (last?.legacySowerSlot ?? 0) + 1;
};

const logEvent = async (
  userId,
  eventType,
  tier,
  stripeEventId,
  metadata = {},
) => {
  try {
    await prisma.subscriptionEvent.create({
      data: { userId, eventType, tier, stripeEventId, metadata },
    });
  } catch (e) {
    console.warn("[StripeWebhook] logEvent failed:", e.message);
  }
};

/**
 * Resolve a Stripe price ID → internal tier ID.
 * 1. Check stripePriceId in SubscriptionTier table.
 * 2. Retrieve the Price from Stripe and check product.metadata.tierId.
 * 3. Slugify product name.
 */
const resolveTierFromPriceId = async (priceId, interval) => {
  if (!priceId) return null;

  const tier = await prisma.subscriptionTier.findFirst({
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

  const data = event.data.object;

  try {
    // Stripe retries deliveries, and two replicas can receive the same
    // delivery at the same time. Claim the event first: the receipt table's
    // primary key is the Stripe event id, so exactly one claim can win and
    // every later delivery is skipped. Checking first and recording later
    // left a window in which both copies applied the change.
    try {
      await prisma.stripeWebhookReceipt.create({
        data: { id: event.id, eventType: event.type },
      });
    } catch (claimError) {
      const isDuplicate = claimError?.code === 'P2002';
      if (isDuplicate) {
        return res.json({ received: true, duplicate: true });
      }
      throw claimError;
    }

    switch (event.type) {
      // ── New checkout / upgrade checkout completed ────────────────────────
      case "checkout.session.completed": {
        const meta = data.metadata ?? {};
        const userId = meta.userId;
        const tier = meta.tier;
        const billingInterval = meta.interval === "month" ? "month" : "year";
        const upgradeFrom = meta.upgradeFrom ?? null; // set when this was an upgrade checkout
        const customerId = data.customer;
        const newSubscriptionId = data.subscription;

        if (!userId || !tier) {
          console.warn(
            "[StripeWebhook] checkout.session.completed: missing userId or tier in metadata",
          );
          break;
        }
        if (isRetiredSowerTier(tier)) break;

        const user = await prisma.systemUser.findUnique({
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
              await resolveTierFromPriceId(price?.id, price?.recurring?.interval) !== newTierId ||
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

          await logEvent(userId, "cancelled", user.subscriptionTier, event.id, {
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
          legacySowerSlot = await getNextLegacySlot();
        }

        await prisma.systemUser.update({
          where: { id: userId },
          data: {
            subscriptionTier: newTierId,
            stripeCustomerId: customerId,
            stripeSubscriptionId: newSubscriptionId,
            accessExpiresAt: periodEnd,
            ...(studyPlan(tier) && { subscriptionSeatLimit: studySeatLimit(tier, paidSubscription) }),
            ...(legacySowerSlot !== user.legacySowerSlot && {
              legacySowerSlot,
            }),
          },
        });

        const eventType =
          user.subscriptionTier === "free" ? "created" : "upgraded";
        await logEvent(userId, eventType, newTierId, event.id, {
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
        let user = await prisma.systemUser.findUnique({
          where: { stripeSubscriptionId: subId },
        });
        if (!user && data.customer) {
          user = await prisma.systemUser.findFirst({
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
        if (!["active", "trialing"].includes(data.status)) {
          if (studyPlan(user.subscriptionTier.replace(/_monthly$/, '')) && user.stripeSubscriptionId === subId) {
            const current = await stripe.subscriptions.retrieve(subId);
            if (!['active', 'trialing'].includes(current.status)) {
              await prisma.systemUser.updateMany({
                where: { id: user.id, stripeSubscriptionId: subId }, data: { accessExpiresAt: new Date() },
              });
            }
          }
          break;
        }

        // Resolve tier from price ID (handles all seeded tiers)
        const isStudy = studyPlan(data.metadata?.tier) || studyPlan(user.subscriptionTier.replace(/_monthly$/, ''));
        const current = isStudy ? await stripe.subscriptions.retrieve(subId) : data;
        if (!['active', 'trialing'].includes(current.status)) break;
        const price = billingPlanItem(current)?.price;
        const priceId = price?.id;
        const interval = price?.recurring?.interval;
        const newTierId = await resolveTierFromPriceId(priceId, interval);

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
          legacySowerSlot = await getNextLegacySlot();
        }

        await prisma.systemUser.update({
          where: { id: user.id },
          data: {
            subscriptionTier: newTierId,
            stripeSubscriptionId: subId,
            ...(periodEnd && { accessExpiresAt: periodEnd }),
            ...(isStudy || studyPlan(base) ? { subscriptionSeatLimit: studySeatLimit(base, current) } : {}),
            ...(legacySowerSlot !== user.legacySowerSlot && {
              legacySowerSlot,
            }),
          },
        });

        await logEvent(user.id, eventType, newTierId, event.id, {
          previousTier: user.subscriptionTier,
          priceId,
          interval,
        });

        console.log(
          `[StripeWebhook] ${eventType}: user ${user.id} → ${newTierId}`,
        );
        break;
      }

      // ── Payment succeeded (renewal) ───────────────────────────────────────
      case "invoice.payment_succeeded": {
        const subscription = data.parent?.subscription_details?.subscription ?? data.subscription;
        const subscriptionId = typeof subscription === "object" ? subscription?.id : subscription;
        if (!subscriptionId) break;

        let user = await prisma.systemUser.findUnique({
          where: { stripeSubscriptionId: subscriptionId },
        });

        // Re-subscription: the user renewed by creating a NEW subscription
        // while the DB still points at the old one. Fall back to the customer
        // so the renewal is recorded and the DB adopts the new sub ID.
        if (!user) {
          try {
            const sub = await stripe.subscriptions.retrieve(subscriptionId);
            const customerId =
              typeof sub.customer === "object" ? sub.customer?.id : sub.customer;
            if (customerId) {
              user = await prisma.systemUser.findFirst({
                where: {
                  stripeCustomerId: customerId,
                  accountStatus: { not: "deleted" },
                },
              });
              if (user && user.stripeSubscriptionId !== subscriptionId) {
                await prisma.systemUser.update({
                  where: { id: user.id },
                  data: {
                    stripeCustomerId: customerId,
                    stripeSubscriptionId: subscriptionId,
                  },
                });
                user = { ...user, stripeCustomerId: customerId, stripeSubscriptionId: subscriptionId };
                console.log(
                  `[StripeWebhook] adopted new subscription ${subscriptionId} for user ${user.id}`,
                );
              }
            }
          } catch (e) {
            console.warn(
              "[StripeWebhook] invoice.payment_succeeded: customer fallback failed:",
              e.message,
            );
          }
        }

        if (user && user.accountStatus === "deleted") {
          console.warn(
            `[StripeWebhook] invoice.payment_succeeded: ignoring deleted user ${user.id}`,
          );
          user = null;
        }

        if (user && !isRetiredSowerTier(user.subscriptionTier) && user.stripeSubscriptionId === subscriptionId) {
          // Get accurate period_end from the subscription itself
          try {
            const sub = await stripe.subscriptions.retrieve(subscriptionId);
            if (studyPlan(user.subscriptionTier.replace(/_monthly$/, '')) &&
                !['active', 'trialing'].includes(sub.status)) break;
            const periodEnd = getSubscriptionPeriodEnd(sub);
            if (!periodEnd)
              throw new Error("Stripe subscription has no period end");
            await prisma.systemUser.update({
              where: { id: user.id },
              data: {
                accessExpiresAt: periodEnd,
                ...(studyPlan(user.subscriptionTier.replace(/_monthly$/, '')) && {
                  subscriptionSeatLimit: studySeatLimit(user.subscriptionTier.replace(/_monthly$/, ''), sub),
                }),
              },
            });
            await logEvent(
              user.id,
              "renewed",
              user.subscriptionTier,
              event.id,
              {
                periodEnd: periodEnd.toISOString(),
              },
            );
            console.log(
              `[StripeWebhook] renewed: user ${user.id} until ${periodEnd.toISOString()}`,
            );
          } catch (e) {
            console.warn(
              "[StripeWebhook] invoice.payment_succeeded: could not fetch subscription:",
              e.message,
            );
          }
        }
        break;
      }

      // ── Subscription cancelled ─────────────────────────────────────────────
      case "customer.subscription.deleted": {
        const subId = data.id;
        const user = await prisma.systemUser.findUnique({
          where: { stripeSubscriptionId: subId },
        });

        if (user && user.accountStatus === "deleted") {
          // Already cancelled during account deletion — avoid re-touching.
          break;
        }

        if (user && user.stripeSubscriptionId === subId) {
          await prisma.systemUser.update({
            where: { id: user.id, stripeSubscriptionId: subId },
            data: {
              subscriptionTier: "free",
              stripeSubscriptionId: null,
              accessExpiresAt: null,
              ...(studyPlan(user.subscriptionTier.replace(/_monthly$/, '')) && { subscriptionSeatLimit: 0 }),
            },
          });
          await logEvent(user.id, "cancelled", "free", event.id, {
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
  } catch (error) {
    console.error("[StripeWebhook] Error processing event:", error);
    // Release the claim so Stripe's retry is not skipped as a duplicate.
    // Without this, a transient failure would consume the event id and the
    // subscription change would never be applied.
    try {
      await prisma.stripeWebhookReceipt.delete({ where: { id: event.id } });
    } catch (releaseError) {
      console.warn(
        "[StripeWebhook] Failed to release event claim:",
        releaseError.message,
      );
    }
    // Return a failure so Stripe retries transient database/API failures.
    return res.status(500).json({ error: "Webhook processing failed" });
  }

  return res.json({ received: true });
};

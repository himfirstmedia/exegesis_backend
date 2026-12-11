import cron from "node-cron";
import Stripe from "stripe";
import { prisma } from "../../config/db.js";
import { cache } from "../../services/cacheService.js";
import { stripeMode } from "./stripeEnvironment.js";
import { applyStripeSubscriptionEvent, STRIPE_SUBSCRIPTION_EVENTS } from "./webhook.js";

const LOOKBACK_SECONDS = 24 * 60 * 60;
const DELIVERY_GRACE_SECONDS = 2 * 60;
const BATCH_SIZE = 100;

export async function reconcileStripeSubscriptions(stripe, mode, now = Date.now()) {
  const end = Math.floor(now / 1000) - DELIVERY_GRACE_SECONDS;
  const events = [];
  for await (const event of stripe.events.list({
    types: STRIPE_SUBSCRIPTION_EVENTS,
    created: { gte: end - LOOKBACK_SECONDS, lte: end },
    limit: BATCH_SIZE,
  })) {
    if (event.livemode === (mode === "LIVE")) events.push(event);
  }

  // Stripe lists newest first. Use Checkout before updates/renewals created
  // in the same second so the user and subscription are linked first.
  events.sort((a, b) => a.created - b.created ||
    STRIPE_SUBSCRIPTION_EVENTS.indexOf(a.type) - STRIPE_SUBSCRIPTION_EVENTS.indexOf(b.type));

  for (let offset = 0; offset < events.length; offset += BATCH_SIZE) {
    const batch = events.slice(offset, offset + BATCH_SIZE);
    const receipts = await prisma.stripeWebhookReceipt.findMany({
      where: { id: { in: batch.map(event => event.id) } },
      select: { id: true },
    });
    const processed = new Set(receipts.map(receipt => receipt.id));
    for (const event of batch) {
      if (processed.has(event.id)) continue;
      try {
        await applyStripeSubscriptionEvent(event, { reconcile: true });
      } catch (error) {
        console.error(`[StripeReconciliation] Could not apply ${event.type} (${event.id}):`, error.message);
      }
    }
  }
}

export function startStripeReconciliation() {
  const mode = stripeMode();
  if (!mode || process.env.STRIPE_RECONCILIATION_ENABLED === "false") return;
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { timeout: 10000, maxNetworkRetries: 1 });

  return cron.schedule("*/5 * * * *", async () => {
    try {
      const lock = await cache.acquireLock(`stripe-reconciliation:${mode}`, 600);
      if (!lock.acquired) return;
      try {
        await reconcileStripeSubscriptions(stripe, mode);
      } finally {
        await lock.release();
      }
    } catch (error) {
      console.error("[StripeReconciliation] Sweep failed:", error.message);
    }
  }, { noOverlap: true });
}

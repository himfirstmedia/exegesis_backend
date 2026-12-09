import Stripe from 'stripe';
import { STUDY_PLANS, basePriceKey, extraPriceKey, matchesStudyPrice } from '../src/modules/subscriptions/planPolicy.js';

const accountId = process.argv[2];
const archive = process.argv.includes('--archive-legacy');
const key = process.env.STRIPE_SECRET_KEY;
if (!accountId?.startsWith('acct_') || !key?.startsWith('sk_test_')) {
  throw new Error('Usage: node --env-file=.env scripts/setup-study-plans.mjs acct_... [--archive-legacy] (test key only)');
}

const stripe = new Stripe(key, { timeout: 10000, maxNetworkRetries: 2 });
if ((await stripe.accounts.retrieve()).id !== accountId) throw new Error('The Stripe key belongs to a different account');

const products = await stripe.products.list({ active: true, limit: 100 }).autoPagingToArray({ limit: 1000 });
const output = [];
async function ensurePrice(tier, name, cents, envName, kind) {
  const lookup = `exegesis_study_${tier}_${kind}_usd_${cents}`;
  const existing = await stripe.prices.list({ lookup_keys: [lookup], expand: ['data.product'], limit: 5 });
  const price = existing.data.find(row => matchesStudyPrice(row, cents) && row.product?.active === true);
  if (price) return output.push(`${envName}=${price.id}`);
  if (existing.data.length) throw new Error(`Stripe lookup ${lookup} already exists in an unusable state`);

  const product = products.find(row => row.metadata?.exegesisStudyPlan === tier && row.metadata?.kind === kind) ??
    await stripe.products.create({
      name, metadata: { exegesisStudyPlan: tier, kind, ...(kind === 'base' && { tierId: tier }) },
    }, { idempotencyKey: `${lookup}_product` });
  const created = await stripe.prices.create({
    product: product.id, currency: 'usd', unit_amount: cents, recurring: { interval: 'month', usage_type: 'licensed' },
    lookup_key: lookup,
  }, { idempotencyKey: `${lookup}_price` });
  if (!matchesStudyPrice(created, cents) || created.livemode !== false) throw new Error(`Unexpected Stripe price: ${lookup}`);
  output.push(`${envName}=${created.id}`);
}

for (const [tier, plan] of Object.entries(STUDY_PLANS)) {
  const name = tier[0].toUpperCase() + tier.slice(1);
  await ensurePrice(tier, name, plan.price, basePriceKey(tier), 'base');
  if (plan.extraPrice) await ensurePrice(tier, `${name} — Additional member`, plan.extraPrice, extraPriceKey(tier), 'extra');
}
console.log(output.join('\n'));

if (archive) {
  for (const product of products) {
    if (product.livemode || !['legacy_sower', 'covenant_sower'].includes(product.metadata?.tierId) ||
        !['Legacy Sower', 'Covenant Sower'].includes(product.name)) continue;
    // Stripe won't archive some products while their default price is active.
    // Keep historical objects and subscriptions: only disable new purchases.
    const prices = await stripe.prices.list({ product: product.id, active: true, limit: 100 }).autoPagingToArray({ limit: 1000 });
    if (product.default_price) await stripe.products.update(product.id, { default_price: '' });
    for (const price of prices) await stripe.prices.update(price.id, { active: false });
    await stripe.products.update(product.id, { active: false });
    console.error(`Archived test product ${product.name} (${prices.length} prices)`);
  }
}

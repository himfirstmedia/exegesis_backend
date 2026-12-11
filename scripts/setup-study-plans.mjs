import Stripe from 'stripe';
import { STUDY_PLANS, studyPlan, basePriceKey, extraPriceKey, matchesStudyPrice } from '../src/modules/subscriptions/planPolicy.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { modeStripeKey } from '../src/modules/subscriptions/stripeEnvironment.js';

const accountId = process.argv[2];
const archive = process.argv.includes('--archive-legacy');
const intervals = process.argv.includes('--both') ? ['month', 'year'] :
  [process.argv.includes('--annual-only') ? 'year' : 'month'];
if (intervals.includes('year') && archive) throw new Error('Annual setup must not archive existing products');
const key = process.env.STRIPE_SECRET_KEY;
const live = key?.startsWith('sk_live_') || key?.startsWith('rk_live_');
const test = key?.startsWith('sk_test_') || key?.startsWith('rk_test_');
if (!accountId?.startsWith('acct_') || (!test && !live) || (live && !process.argv.includes('--allow-live'))) {
  throw new Error('Usage: node --env-file=.env scripts/setup-study-plans.mjs acct_... [--both] [--mode-env] [--write-env]. Live keys additionally require --allow-live.');
}
if (live && archive) throw new Error('Live setup cannot archive existing products');

const stripe = new Stripe(key, { timeout: 10000, maxNetworkRetries: 2 });
if ((await stripe.accounts.retrieve()).id !== accountId) throw new Error('The Stripe key belongs to a different account');

const products = await stripe.products.list({ active: true, limit: 100 }).autoPagingToArray({ limit: 1000 });
const output = [];
async function ensurePrice(tier, name, cents, envName, kind, interval) {
  if (process.argv.includes('--mode-env')) envName = modeStripeKey(envName);
  const lookup = `exegesis_study_${tier}_${kind}${interval === 'year' ? '_year' : ''}_usd_${cents}`;
  const existing = await stripe.prices.list({ lookup_keys: [lookup], expand: ['data.product'], limit: 5 });
  const price = existing.data.find(row => matchesStudyPrice(row, cents, interval) && row.product?.active === true &&
    row.product.metadata?.exegesisStudyPlan === tier && row.product.metadata?.kind === kind);
  if (price) return output.push(`${envName}=${price.id}`);
  if (existing.data.length) throw new Error(`Stripe lookup ${lookup} already exists in an unusable state`);

  let product = products.find(row => row.metadata?.exegesisStudyPlan === tier && row.metadata?.kind === kind);
  if (!product) {
    product = await stripe.products.create({
      name, metadata: { exegesisStudyPlan: tier, kind, ...(kind === 'base' && { tierId: tier }) },
    }, { idempotencyKey: `exegesis_study_${tier}_${kind}_product` });
    products.push(product);
  }
  const created = await stripe.prices.create({
    product: product.id, currency: 'usd', unit_amount: cents, recurring: { interval, usage_type: 'licensed' },
    lookup_key: lookup,
  }, { idempotencyKey: `${lookup}_price` });
  if (!matchesStudyPrice(created, cents, interval) || created.livemode !== live) throw new Error(`Unexpected Stripe price: ${lookup}`);
  output.push(`${envName}=${created.id}`);
}

for (const interval of intervals) for (const tier of Object.keys(STUDY_PLANS)) {
  const plan = studyPlan(tier, interval);
  const name = tier[0].toUpperCase() + tier.slice(1);
  await ensurePrice(tier, name, plan.price, basePriceKey(tier, interval), 'base', interval);
  if (plan.extraPrice) await ensurePrice(tier, `${name} — Additional member`, plan.extraPrice, extraPriceKey(tier, interval), 'extra', interval);
}
if (process.argv.includes('--write-env')) {
  let contents = readFileSync('.env', 'utf8');
  for (const line of output) {
    const name = line.split('=')[0];
    const pattern = new RegExp(`^${name}=.*$`, 'm');
    contents = pattern.test(contents) ? contents.replace(pattern, line) : `${contents.trimEnd()}\n${line}\n`;
  }
  writeFileSync('.env', contents);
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

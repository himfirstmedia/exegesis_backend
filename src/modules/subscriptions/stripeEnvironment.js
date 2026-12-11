/** Stripe objects and signing secrets are isolated by API-key mode. */
export function stripeMode() {
  const key = process.env.STRIPE_SECRET_KEY || '';
  if (/^(sk|rk)_test_/.test(key)) return 'TEST';
  if (/^(sk|rk)_live_/.test(key)) return 'LIVE';
  return null;
}

export function modeStripeKey(name) {
  const mode = stripeMode();
  return mode && typeof name === 'string' && name.startsWith('STRIPE_') ? `STRIPE_${mode}_${name.slice(7)}` : null;
}

export function hasScopedStripeValue(name) {
  if (typeof name !== 'string' || !name.startsWith('STRIPE_')) return false;
  const suffix = name.slice(7);
  return ['TEST', 'LIVE'].some(mode => Object.hasOwn(process.env, `STRIPE_${mode}_${suffix}`));
}

export function stripeValue(name) {
  // Once a setting is scoped, a missing or blank value for the active mode
  // must not fall back to a legacy value from another account.
  const key = modeStripeKey(name);
  if (hasScopedStripeValue(name)) return key ? process.env[key] : undefined;
  return process.env[name];
}

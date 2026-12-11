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

export function hasModeStripeValue(name) {
  const key = modeStripeKey(name);
  return !!key && Object.hasOwn(process.env, key);
}

export function stripeValue(name) {
  // An explicitly blank mode-specific value disables that mapping. Never fall
  // back to a different account's legacy value in that case.
  const key = modeStripeKey(name);
  return key && Object.hasOwn(process.env, key) ? process.env[key] : process.env[name];
}

import { emailTemplates } from '../../utils/emailTemplates.js';
import { studyPlan } from './planPolicy.js';
import { stripeMode } from './stripeEnvironment.js';

export const delinquent = status => status === 'past_due' || status === 'unpaid';

// Use Stripe's current expanded invoice, not the event snapshot: events can
// arrive after recovery, and multiple retries have different event IDs.
export async function recordRenewalFailure(db, user, subscription, event) {
  const invoice = subscription.latest_invoice;
  const customer = subscription.customer?.id ?? subscription.customer;
  if (!delinquent(subscription.status) || !user?.stripeSubscriptionId ||
      subscription.id !== user.stripeSubscriptionId || user.accountStatus !== 'active' ||
      !studyPlan(user.subscriptionTier.replace(/_monthly$/, '')) ||
      (customer && customer !== user.stripeCustomerId) ||
      (subscription.metadata?.userId && subscription.metadata.userId !== user.id)) return null;

  if (event?.type === 'invoice.payment_failed' && invoice?.id !== event.data.object.id) return null;
  if (!invoice?.id || invoice.billing_reason !== 'subscription_cycle' ||
      !invoice.attempted || invoice.paid || !['open', 'uncollectible'].includes(invoice.status) ||
      !Number.isFinite(invoice.created)) return null;

  const configured = Number(process.env.STRIPE_RENEWAL_GRACE_HOURS ?? 72);
  const hours = Number.isInteger(configured) && configured >= 0 && configured <= 720 ? configured : 72;
  const start = invoice.status_transitions?.finalized_at ?? invoice.created;
  // Never grant another window while a previous renewal is still unresolved.
  const deadline = user.failedRenewalInvoiceId && user.accessExpiresAt
    ? new Date(user.accessExpiresAt) : new Date(start * 1000 + hours * 3600000);
  if (subscription.status === 'unpaid' && deadline > new Date()) deadline.setTime(Date.now());
  const changes = { failedRenewalInvoiceId: invoice.id, accessExpiresAt: deadline };
  const sameInvoice = user.failedRenewalInvoiceId === invoice.id;
  if (sameInvoice && Number(user.accessExpiresAt) === Number(deadline)) return changes;

  // The status endpoint can race the webhook. Claim the transition and
  // enqueue the notification atomically, even when Stripe retries delivery.
  const result = await db.systemUser.updateMany({
    where: { id: user.id, accountStatus: 'active', stripeSubscriptionId: subscription.id,
      failedRenewalInvoiceId: user.failedRenewalInvoiceId ?? null, accessExpiresAt: user.accessExpiresAt },
    data: changes,
  });
  if (!result.count) throw new Error('Subscription changed during renewal sync');
  if (!sameInvoice) {
    await db.subscriptionEvent.create({ data: {
      userId: user.id, eventType: 'payment_failed', tier: user.subscriptionTier,
      stripeEventId: event?.id ?? null, metadata: { invoiceId: invoice.id, deadline: deadline.toISOString() },
    } });
    if (user.email && user.emailVerified) {
      const mail = emailTemplates.renewalFailed({ deadline, sandbox: stripeMode() === 'TEST' });
      await db.message.create({ data: { recipient: user.email, subject: mail.subject,
        message: mail.html, textMessage: mail.text, status: 'PENDING', sendCount: 0n, createdOn: new Date() } });
    }
  }
  return changes;
}

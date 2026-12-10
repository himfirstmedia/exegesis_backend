import { prisma } from '../../config/db.js';
import { formatApiResponse } from '../../utils/helpers.js';
import { emailTemplates } from '../../utils/emailTemplates.js';
import { emitToUser, REALTIME_EVENTS } from '../../realtime/index.js';
import { sendToUsers } from '../push/service.js';

const ownerFields = {
  id: true, email: true, firstName: true, lastName: true, accountStatus: true,
  subscriptionTier: true, stripeSubscriptionId: true, subscriptionSeatLimit: true, accessExpiresAt: true,
};
const bySeniority = [{ acceptedAt: { sort: 'asc', nulls: 'last' } }, { invitedAt: 'asc' }, { id: 'asc' }];
const activeOwner = (owner, subscriptionId) => owner?.accountStatus === 'active' &&
  owner.stripeSubscriptionId === subscriptionId && !!subscriptionId &&
  ['family_monthly', 'group_monthly'].includes(owner.subscriptionTier) &&
  owner.subscriptionSeatLimit > 1 && new Date(owner.accessExpiresAt) > new Date();
const seatWhere = (ownerId, subscriptionId) => ({ ownerId, subscriptionId });
const capacity = owner => owner.subscriptionSeatLimit - 1;
const reply = (res, status, message, data) => res.status(status).json(formatApiResponse({ status, message, data }));

async function seatHasAccess(db, seat) {
  if (!seat?.acceptedAt || !activeOwner(seat.owner, seat.subscriptionId)) return false;
  const seats = await db.subscriptionSeat.findMany({
    where: { ...seatWhere(seat.ownerId, seat.subscriptionId), acceptedAt: { not: null } },
    orderBy: bySeniority, take: capacity(seat.owner), select: { id: true },
  });
  return seats.some(item => item.id === seat.id);
}

export async function getSeatEntitlement(memberId) {
  try {
    const seat = await prisma.subscriptionSeat.findUnique({
      where: { memberId }, include: { owner: { select: ownerFields } },
    });
    return await seatHasAccess(prisma, seat) ? {
      subscriptionTier: seat.owner.subscriptionTier,
      accessExpiresAt: seat.owner.accessExpiresAt,
    } : null;
  } catch (error) {
    // A deployment that has not applied the seat migration must keep serving
    // existing free/paid users instead of failing every gated request.
    if (error?.code === 'P2021' || error?.code === 'P2022') return null;
    throw error;
  }
}

export async function listSeats(req, res, next) {
  try {
    const account = await prisma.systemUser.findUnique({
      where: { id: req.user.id }, select: { ...ownerFields, emailVerified: true },
    });
    if (account?.accountStatus !== 'active') return reply(res, 403, 'Account unavailable');
    const owner = activeOwner(account, account.stripeSubscriptionId);
    const [members, current, invitations] = await Promise.all([
      owner ? prisma.subscriptionSeat.findMany({
        where: seatWhere(account.id, account.stripeSubscriptionId),
        orderBy: bySeniority, select: { id: true, email: true, acceptedAt: true },
      }) : [],
      prisma.subscriptionSeat.findUnique({ where: { memberId: account.id }, include: { owner: { select: ownerFields } } }),
      account.emailVerified ? prisma.subscriptionSeat.findMany({
        where: { email: account.email.toLowerCase(), memberId: null },
        include: { owner: { select: ownerFields } }, orderBy: { invitedAt: 'desc' },
      }) : [],
    ]);
    return reply(res, 200, 'Plan members retrieved', {
      limit: owner ? account.subscriptionSeatLimit : 0,
      members: members.map((member, index) => ({ ...member, withinLimit: index < capacity(account) })),
      membership: current ? { id: current.id, ownerName: ownerName(current.owner), active: await seatHasAccess(prisma, current) } : null,
      invitations: invitations.filter(seat => activeOwner(seat.owner, seat.subscriptionId))
        .map(seat => ({ id: seat.id, ownerName: ownerName(seat.owner), plan: seat.owner.subscriptionTier })),
    });
  } catch (error) {
    next(error);
  }
}

const ownerName = owner => `${owner.firstName} ${owner.lastName}`.trim();

const planName = tier => ({ individual: 'Individual', family: 'Family', group: 'Group' }[String(tier).replace(/_monthly$/, '').replace(/_sower$/, '')] || 'Bible Study');
const appUrl = () => (process.env.FRONTEND_URL || process.env.CLIENT_URL || 'https://app.exegesisproject.org')
  .replace(/\/+$/, '');

// Notify an invitee on every channel we have. The invitation row is already
// committed, so a socket or email outage must never fail the owner's request.
export async function notifyPlanInvitation({ email, inviteId, owner }) {
  const ownerLabel = ownerName(owner) || owner.username || 'A plan owner';
  const planLabel = planName(owner.subscriptionTier);
  const inviteUrl = `${appUrl()}/sower/invite?invite=${encodeURIComponent(inviteId)}`;
  const notifyExistingUser = async () => {
    const invitee = await prisma.systemUser.findUnique({
      where: { email }, select: { id: true, emailVerified: true, accountStatus: true },
    });
    if (invitee?.emailVerified && invitee.accountStatus === 'active') {
      const notification = {
        title: `${ownerLabel} invited you to the ${planLabel} plan`,
        body: 'Open Exegesis to accept your invitation.',
        data: {
          kind: 'plan-invitation',
          notificationId: `plan-invitation-${inviteId}`,
          screen: 'Sower',
          invite: inviteId,
          deepLink: `exegesis://sower?invite=${inviteId}`,
          link: `/sower?invite=${encodeURIComponent(inviteId)}`,
        },
      };
      // Always send to mobile tokens: a connected browser or another device
      // does not tell us whether this phone is running the app.
      const push = sendToUsers([invitee.id], { ...notification, platforms: ['ios', 'android'] });
      try {
        emitToUser(invitee.id, REALTIME_EVENTS.notificationNew, notification);
      } finally {
        await push;
      }
    }
  };
  const queueEmail = async () => {
    const template = await emailTemplates.planInvitation({
      ownerName: ownerLabel, planName: planLabel, inviteUrl,
    });
    await prisma.message.create({
      data: {
        message: template.html,
        recipient: email,
        subject: template.subject,
        status: 'PENDING',
        sendCount: 0n,
        createdOn: new Date(),
      },
    });
  };
  await Promise.all([
    notifyExistingUser().catch(error => console.warn('[PlanInvite] Realtime delivery failed:', error.message)),
    queueEmail().catch(error => console.warn('[PlanInvite] Email queue failed:', error.message)),
  ]);
}

export async function changeSeats(req, res, next) {
  const { action, id } = req.body ?? {};
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!['invite', 'accept', 'remove'].includes(action) ||
      (action === 'invite' ? (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) : typeof id !== 'string' || !id)) {
    return reply(res, 400, 'Invalid plan member request');
  }
  try {
    let changedUserIds = [];
    const result = await prisma.$transaction(async tx => {
      const seat = action === 'invite' ? null : await tx.subscriptionSeat.findUnique({ where: { id } });
      if (action !== 'invite' && !seat) return [404, 'Plan member not found'];
      const ownerId = seat?.ownerId ?? req.user.id;
      await tx.$queryRaw`SELECT id FROM system_users WHERE id = ${ownerId} FOR UPDATE`;
      const owner = await tx.systemUser.findUnique({ where: { id: ownerId }, select: ownerFields });
      if (action === 'remove') {
        if (seat.ownerId !== req.user.id && seat.memberId !== req.user.id) return [404, 'Plan member not found'];
        changedUserIds = [seat.memberId, seat.ownerId].filter(Boolean);
        await tx.subscriptionSeat.deleteMany({ where: { id, OR: [{ ownerId: req.user.id }, { memberId: req.user.id }] } });
        return [200, 'Plan member removed'];
      }
      const subscriptionId = seat?.subscriptionId ?? owner?.stripeSubscriptionId;
      if (!activeOwner(owner, subscriptionId)) return [409, 'This membership plan is not active'];
      const where = seatWhere(ownerId, subscriptionId);
      if (action === 'invite') {
        if (email === owner.email.toLowerCase()) return [400, 'The plan owner already has a seat'];
        const existing = await tx.subscriptionSeat.findUnique({ where: { subscriptionId_email: { subscriptionId, email } } });
        if (existing?.acceptedAt) return [409, 'This person is already a member of this plan'];
        const invitee = await tx.systemUser.findFirst({
          where: { email: { equals: email, mode: 'insensitive' } },
          select: { id: true, emailVerified: true, accountStatus: true },
        });
        if (invitee && invitee.id === owner.id) return [400, 'The plan owner already has a seat'];
        if (invitee && invitee.accountStatus !== 'active') {
          return [409, 'This account is suspended and cannot join a plan'];
        }
        let account = 'none';
        if (invitee) {
          const current = await tx.subscriptionSeat.findUnique({
            where: { memberId: invitee.id }, include: { owner: { select: ownerFields } },
          });
          if (await seatHasAccess(tx, current)) {
            return [409, 'This person is already on another plan. They need to leave it before joining this one.'];
          }
          account = invitee.emailVerified ? 'active' : 'unverified';
        }
        if (existing) {
          return [200, 'Invitation already pending. We sent it again.', { id: existing.id, accepted: false, account }];
        }
        if (await tx.subscriptionSeat.count({ where }) >= capacity(owner)) return [409, 'No seats are available'];
        const invite = await tx.subscriptionSeat.create({ data: { ...where, email } });
        const message = account === 'none'
          ? 'Invitation sent. They will need to create an account with this email.'
          : account === 'unverified'
            ? 'Invitation sent. They need to verify their email before accepting.'
            : 'Invitation sent.';
        return [200, message, { id: invite.id, accepted: false, account }];
      }

      const account = await tx.systemUser.findUnique({
        where: { id: req.user.id }, select: { email: true, emailVerified: true, accountStatus: true },
      });
      if (!account?.emailVerified || account.accountStatus !== 'active' || seat.email !== account.email.toLowerCase()) {
        return [404, 'Invitation not found for this verified email'];
      }
      if (seat.memberId === req.user.id) return [200, 'Invitation already accepted'];
      if (seat.memberId || await tx.subscriptionSeat.count({ where: { ...where, acceptedAt: { not: null } } }) >= capacity(owner)) {
        return [409, 'No seats are available'];
      }
      const previous = await tx.subscriptionSeat.findUnique({
        where: { memberId: req.user.id }, include: { owner: { select: ownerFields } },
      });
      if (await seatHasAccess(tx, previous)) return [409, 'Leave your current plan before joining another'];
      if (previous) await tx.subscriptionSeat.delete({ where: { id: previous.id } });
      const updated = await tx.subscriptionSeat.updateMany({
        where: { id, memberId: null }, data: { memberId: req.user.id, acceptedAt: new Date() },
      });
      if (updated.count === 1) changedUserIds = [req.user.id, ownerId, previous?.ownerId].filter(Boolean);
      return updated.count === 1 ? [200, 'Invitation accepted'] : [409, 'Invitation is no longer available'];
    });
    const [status, message, data] = result;
    if (status === 200 && changedUserIds.length) {
      const payload = { reason: action === 'accept' ? 'membership-accepted' : 'membership-removed' };
      for (const userId of new Set(changedUserIds)) {
        try { emitToUser(userId, REALTIME_EVENTS.subscriptionChanged, payload); }
        catch (error) { console.warn('[PlanMembership] Realtime refresh failed:', error.message); }
      }
    }
    if (action === 'invite' && status === 200 && data?.id && !data.accepted) {
      const owner = await prisma.systemUser.findUnique({
        where: { id: req.user.id },
        select: { firstName: true, lastName: true, username: true, subscriptionTier: true },
      });
      if (owner) await notifyPlanInvitation({ email, inviteId: data.id, owner });
    }
    return reply(res, status, message, data);
  } catch (error) {
    if (error.code === 'P2002') return reply(res, 409, 'Leave your current plan before joining another');
    next(error);
  }
}

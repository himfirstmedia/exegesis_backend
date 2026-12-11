import { changeSeats, getSeatEntitlement, listSeats, notifyPlanInvitation } from './seats.js';
import { prisma } from '../../config/db.js';
import { emitToUser, REALTIME_EVENTS } from '../../realtime/index.js';
import { emailTemplates } from '../../utils/emailTemplates.js';
import { sendToUsers } from '../push/service.js';

jest.mock('../../config/db.js', () => ({
  prisma: {
    subscriptionSeat: {
      findUnique: jest.fn(), findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn(),
      create: jest.fn(), updateMany: jest.fn(), deleteMany: jest.fn(), delete: jest.fn(),
    },
    systemUser: { findUnique: jest.fn() },
    $transaction: jest.fn(),
    $queryRaw: jest.fn(),
    message: { create: jest.fn() },
  },
}));
jest.mock('../../realtime/index.js', () => ({
  ...jest.requireActual('../../realtime/events.js'),
  emitToUser: jest.fn(),
}));
jest.mock('../push/service.js', () => ({
  sendToUsers: jest.fn().mockResolvedValue({ sent: 1 }),
}));
jest.mock('../../utils/emailTemplates.js', () => ({
  emailTemplates: {
    planInvitation: jest.fn(async () => ({ subject: 'Join the Family plan', html: '<p>Join</p>' })),
  },
}));

const future = new Date(Date.now() + 86_400_000);
const owner = {
  id: 'owner', firstName: 'Plan', lastName: 'Owner', email: 'owner@example.com',
  accountStatus: 'active', subscriptionTier: 'family_monthly',
  stripeSubscriptionId: 'sub_1', subscriptionSeatLimit: 5, accessExpiresAt: future,
};
const seat = (overrides = {}) => ({
  id: 'seat-1', ownerId: 'owner', subscriptionId: 'sub_1', email: 'member@example.com',
  memberId: 'member', acceptedAt: new Date(), invitedAt: new Date(), owner, ...overrides,
});

beforeEach(() => jest.clearAllMocks());

test('returns inherited access for an accepted seat inside the paid capacity', async () => {
  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat());
  prisma.subscriptionSeat.findMany.mockResolvedValue([{ id: 'seat-1' }]);
  await expect(getSeatEntitlement('member')).resolves.toEqual({
    subscriptionTier: 'family_monthly', accessExpiresAt: future,
  });
});

test('annual family membership inherits the same paid access and owner expiry', async () => {
  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat({ owner: { ...owner, subscriptionTier: 'family' } }));
  prisma.subscriptionSeat.findMany.mockResolvedValue([{ id: 'seat-1' }]);
  await expect(getSeatEntitlement('member')).resolves.toEqual({
    subscriptionTier: 'family', accessExpiresAt: future,
  });
});

test('ignores pending, expired, cancelled, and over-capacity seats', async () => {
  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat({ acceptedAt: null }));
  await expect(getSeatEntitlement('member')).resolves.toBeNull();

  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat({
    owner: { ...owner, accessExpiresAt: new Date(Date.now() - 1000) },
  }));
  await expect(getSeatEntitlement('member')).resolves.toBeNull();

  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat({
    owner: { ...owner, stripeSubscriptionId: null },
  }));
  await expect(getSeatEntitlement('member')).resolves.toBeNull();

  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat());
  prisma.subscriptionSeat.findMany.mockResolvedValue([]);
  await expect(getSeatEntitlement('member')).resolves.toBeNull();
});

test('degrades to no inherited access before the seat migration is applied', async () => {
  prisma.subscriptionSeat.findUnique.mockRejectedValue(Object.assign(
    new Error('The table `subscription_seats` does not exist'),
    { code: 'P2021' },
  ));
  await expect(getSeatEntitlement('member')).resolves.toBeNull();
});

test('notifies a verified invitee by socket, mobile push, and email', async () => {
  prisma.systemUser.findUnique.mockResolvedValue({
    id: 'member', emailVerified: true, accountStatus: 'active',
  });
  await notifyPlanInvitation({
    email: 'member@example.com', inviteId: 'seat-1', owner, expiration: future,
  });

  expect(emitToUser).toHaveBeenCalledWith('member', REALTIME_EVENTS.notificationNew, expect.objectContaining({
    title: 'Plan Owner invited you to the Family plan',
    data: expect.objectContaining({ screen: 'Sower', invite: 'seat-1', link: '/sower?invite=seat-1' }),
  }));
  const socketPayload = emitToUser.mock.calls[0][2];
  expect(sendToUsers).toHaveBeenCalledWith(['member'], {
    ...socketPayload, platforms: ['ios', 'android'], ttlSeconds: expect.any(Number),
  });
  expect(emailTemplates.planInvitation).toHaveBeenCalledWith(expect.objectContaining({
    ownerName: 'Plan Owner', planName: 'Family',
    inviteUrl: expect.stringContaining('/sower/invite?invite=seat-1'),
  }));
  expect(prisma.message.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      recipient: 'member@example.com', status: 'PENDING', subject: 'Join the Family plan',
    }),
  });
});

test('still emails an address with no verified app account', async () => {
  prisma.systemUser.findUnique.mockResolvedValue(null);

  await notifyPlanInvitation({
    email: 'new@example.com', inviteId: 'seat-2', owner, expiration: future,
  });

  expect(emitToUser).not.toHaveBeenCalled();
  expect(sendToUsers).not.toHaveBeenCalled();
  expect(prisma.message.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ recipient: 'new@example.com' }),
  });
});

test('a socket outage never fails the invitation email', async () => {
  prisma.systemUser.findUnique.mockResolvedValue({
    id: 'member', emailVerified: true, accountStatus: 'active',
  });
  emitToUser.mockImplementationOnce(() => { throw new Error('socket unavailable'); });

  await expect(notifyPlanInvitation({
    email: 'member@example.com', inviteId: 'seat-3', owner, expiration: future,
  })).resolves.toBeUndefined();

  expect(prisma.message.create).toHaveBeenCalled();
  expect(sendToUsers).toHaveBeenCalledTimes(1);
});

const response = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
const runTransaction = () => prisma.$transaction.mockImplementation(async callback => callback(prisma));

test('broadcasts a subscription refresh to member and owner when an invitation is accepted', async () => {
  runTransaction();
  prisma.subscriptionSeat.findUnique.mockImplementation(async ({ where }) => {
    if (where.id === 'seat-1') return seat({ memberId: null });
    return null;
  });
  prisma.systemUser.findUnique.mockImplementation(async ({ where }) => {
    if (where.id === 'owner') return owner;
    if (where.id === 'member') return { email: 'member@example.com', emailVerified: true, accountStatus: 'active' };
    return null;
  });
  prisma.subscriptionSeat.count.mockResolvedValue(0);
  prisma.subscriptionSeat.updateMany.mockResolvedValue({ count: 1 });

  const res = response();
  await changeSeats({ user: { id: 'member' }, body: { action: 'accept', id: 'seat-1' } }, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(200);
  expect(emitToUser).toHaveBeenCalledTimes(2);
  expect(emitToUser).toHaveBeenCalledWith('member', REALTIME_EVENTS.subscriptionChanged, { reason: 'membership-accepted' });
  expect(emitToUser).toHaveBeenCalledWith('owner', REALTIME_EVENTS.subscriptionChanged, { reason: 'membership-accepted' });
});

test('broadcasts a subscription refresh to member and owner when a member is removed', async () => {
  runTransaction();
  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat());
  prisma.systemUser.findUnique.mockResolvedValue(owner);
  prisma.subscriptionSeat.deleteMany.mockResolvedValue({ count: 1 });

  const res = response();
  await changeSeats({ user: { id: 'owner' }, body: { action: 'remove', id: 'seat-1' } }, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(200);
  expect(emitToUser).toHaveBeenCalledTimes(2);
  expect(emitToUser).toHaveBeenCalledWith('member', REALTIME_EVENTS.subscriptionChanged, { reason: 'membership-removed' });
  expect(emitToUser).toHaveBeenCalledWith('owner', REALTIME_EVENTS.subscriptionChanged, { reason: 'membership-removed' });
});

test('broadcasts to the member and owner when a member leaves on their own', async () => {
  runTransaction();
  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat());
  prisma.systemUser.findUnique.mockResolvedValue(owner);
  prisma.subscriptionSeat.deleteMany.mockResolvedValue({ count: 1 });

  const res = response();
  await changeSeats({ user: { id: 'member' }, body: { action: 'remove', id: 'seat-1' } }, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(200);
  expect(emitToUser).toHaveBeenCalledWith('member', REALTIME_EVENTS.subscriptionChanged, { reason: 'membership-removed' });
  expect(emitToUser).toHaveBeenCalledWith('owner', REALTIME_EVENTS.subscriptionChanged, { reason: 'membership-removed' });
});

test('does not broadcast when the membership change fails', async () => {
  runTransaction();
  prisma.subscriptionSeat.findUnique.mockImplementation(async ({ where }) => {
    if (where.id === 'seat-1') return seat({ memberId: null });
    return null;
  });
  prisma.systemUser.findUnique.mockImplementation(async ({ where }) => {
    if (where.id === 'owner') return owner;
    if (where.id === 'member') return { email: 'member@example.com', emailVerified: true, accountStatus: 'active' };
    return null;
  });
  prisma.subscriptionSeat.count.mockResolvedValue(0);
  prisma.subscriptionSeat.updateMany.mockResolvedValue({ count: 0 });

  const res = response();
  await changeSeats({ user: { id: 'member' }, body: { action: 'accept', id: 'seat-1' } }, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(409);
  expect(emitToUser).not.toHaveBeenCalled();
});

const invite = async ({ existing = null, invitee = null, currentSeat = null, seatsUsed = 1 } = {}) => {
  runTransaction();
  prisma.subscriptionSeat.findUnique.mockImplementation(async ({ where }) => {
    if (where.subscriptionId_email) return existing;
    if (where.memberId) return currentSeat;
    if (where.id) return currentSeat;
    return null;
  });
  prisma.subscriptionSeat.count.mockResolvedValue(seatsUsed);
  prisma.subscriptionSeat.create.mockImplementation(async ({ data }) => ({ ...data, id: 'seat-new', acceptedAt: null }));
  prisma.systemUser.findUnique.mockImplementation(async ({ where }) => {
    if (where.email) return invitee;
    if (where.id === 'owner') return owner;
    return null;
  });
  const res = response();
  await changeSeats({ user: { id: 'owner' }, body: { action: 'invite', email: 'new@example.com' } }, res, jest.fn());
  return { res, payload: res.json.mock.calls[0][0] };
};

test('invites an address without an account and explains the next step', async () => {
  const { res, payload } = await invite();

  expect(res.status).toHaveBeenCalledWith(200);
  expect(payload.returnData).toMatchObject({ id: 'seat-new', accepted: false, account: 'none' });
  expect(payload.returnMessage).toMatch(/create an account/);
  expect(prisma.message.create).toHaveBeenCalled();
});

test('resends a pending invitation instead of creating a duplicate', async () => {
  const { res, payload } = await invite({ existing: seat({ id: 'seat-pending', acceptedAt: null, memberId: null }) });

  expect(res.status).toHaveBeenCalledWith(200);
  expect(payload.returnMessage).toMatch(/already pending/);
  expect(payload.returnData).toMatchObject({ id: 'seat-pending', accepted: false });
  expect(prisma.subscriptionSeat.create).not.toHaveBeenCalled();
});

test('refuses to invite someone who already accepted a seat on this plan', async () => {
  const { res, payload } = await invite({ existing: { id: 'seat-1', acceptedAt: new Date() } });

  expect(res.status).toHaveBeenCalledWith(409);
  expect(payload.returnMessage).toMatch(/already a member of this plan/);
  expect(prisma.subscriptionSeat.create).not.toHaveBeenCalled();
});

test('refuses to invite an active member of another plan', async () => {
  const invitee = { id: 'other-member', emailVerified: true, accountStatus: 'active' };
  const currentSeat = seat({ id: 'other-seat', ownerId: 'other-owner', memberId: 'other-member', owner: { ...owner, id: 'other-owner' } });
  prisma.subscriptionSeat.findMany.mockResolvedValue([{ id: 'other-seat' }]);

  const { res, payload } = await invite({ invitee, currentSeat });

  expect(res.status).toHaveBeenCalledWith(409);
  expect(payload.returnMessage).toMatch(/already on another plan/);
  expect(prisma.subscriptionSeat.create).not.toHaveBeenCalled();
});

test('refuses to invite a suspended account', async () => {
  const { res, payload } = await invite({ invitee: { id: 'suspended', emailVerified: true, accountStatus: 'suspended' } });

  expect(res.status).toHaveBeenCalledWith(409);
  expect(payload.returnMessage).toMatch(/suspended/);
  expect(prisma.subscriptionSeat.create).not.toHaveBeenCalled();
});

test('invites an existing account that still needs to verify its email', async () => {
  const { res, payload } = await invite({ invitee: { id: 'unverified', emailVerified: false, accountStatus: 'active' } });

  expect(res.status).toHaveBeenCalledWith(200);
  expect(payload.returnData).toMatchObject({ account: 'unverified' });
  expect(payload.returnMessage).toMatch(/verify their email/);
});

test('refuses an invitation to the plan owner', async () => {
  runTransaction();
  prisma.subscriptionSeat.findUnique.mockResolvedValue(null);
  prisma.systemUser.findUnique.mockResolvedValue(owner);

  const res = response();
  await changeSeats({ user: { id: 'owner' }, body: { action: 'invite', email: 'owner@example.com' } }, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(400);
  expect(prisma.subscriptionSeat.create).not.toHaveBeenCalled();
});

const eightDaysAgo = () => new Date(Date.now() - 8 * 86_400_000);

test('binds a new invitation to the existing account without cancelling or changing its paid plan', async () => {
  const invitee = { id: 'paid', emailVerified: true, accountStatus: 'active', subscriptionTier: 'individual_monthly' };
  const { res, payload } = await invite({ invitee });

  expect(res.status).toHaveBeenCalledWith(200);
  expect(prisma.subscriptionSeat.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ invitedUserId: 'paid', email: 'new@example.com' }),
  });
  expect(payload.returnData.expiresAt).toBeDefined();
});

test('reissues an expired invitation with a new ID and excludes expired reservations from capacity', async () => {
  const existing = seat({ memberId: null, acceptedAt: null, invitedAt: eightDaysAgo() });
  const { res, payload } = await invite({ existing });

  expect(res.status).toHaveBeenCalledWith(200);
  expect(prisma.subscriptionSeat.count).toHaveBeenCalledWith({ where: {
    ownerId: 'owner', subscriptionId: 'sub_1',
    OR: [{ acceptedAt: { not: null } }, { invitedAt: { gt: expect.any(Date) } }],
  } });
  expect(prisma.subscriptionSeat.delete).toHaveBeenCalledWith({ where: { id: existing.id } });
  expect(payload.returnData.id).not.toBe(existing.id);
});

async function attemptAcceptance(accountOverrides = {}, seatOverrides = {}) {
  runTransaction();
  const pending = seat({ memberId: null, acceptedAt: null, ...seatOverrides });
  prisma.subscriptionSeat.findUnique.mockImplementation(async ({ where }) => where.id ? pending : null);
  prisma.systemUser.findUnique.mockImplementation(async ({ where }) => where.id === 'owner' ? owner : ({
    id: 'member', email: 'member@example.com', emailVerified: true, accountStatus: 'active',
    subscriptionTier: 'free', ...accountOverrides,
  }));
  prisma.subscriptionSeat.count.mockResolvedValue(0);
  prisma.subscriptionSeat.updateMany.mockResolvedValue({ count: 1 });
  const res = response();
  await changeSeats({ user: { id: 'member' }, body: { action: 'accept', id: pending.id } }, res, jest.fn());
  return res;
}

test.each([
  ['another email', { email: 'someone-else@example.com' }, {}],
  ['an unverified email', { emailVerified: false }, {}],
  ['a different account with the same email', {}, { invitedUserId: 'original-invitee' }],
])('hides invitation details from %s even if the link has expired', async (_label, account, invitation) => {
  const res = await attemptAcceptance(account, { ...invitation, invitedAt: eightDaysAgo() });
  expect(res.status).toHaveBeenCalledWith(404);
  expect(prisma.subscriptionSeat.updateMany).not.toHaveBeenCalled();
});

test('returns expired only to the eligible account and does not grant a seat', async () => {
  const res = await attemptAcceptance({}, { invitedUserId: 'member', invitedAt: eightDaysAgo() });
  expect(res.status).toHaveBeenCalledWith(410);
  expect(prisma.subscriptionSeat.updateMany).not.toHaveBeenCalled();
});

test('blocks acceptance while a linked Individual plan is still on the account, even past its cached end date', async () => {
  const res = await attemptAcceptance({
    subscriptionTier: 'individual_monthly', stripeSubscriptionId: 'sub_individual', accessExpiresAt: eightDaysAgo(),
  });
  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json.mock.calls[0][0].returnMessage).toMatch(/current paid plan must end/);
  expect(prisma.subscriptionSeat.updateMany).not.toHaveBeenCalled();
});

test.each(['individual_monthly', 'legacy_sower_monthly', 'covenant_sower_monthly'])(
  'allows acceptance with expired or retired %s',
  async subscriptionTier => {
    const res = await attemptAcceptance({ subscriptionTier, accessExpiresAt: eightDaysAgo() });
    expect(res.status).toHaveBeenCalledWith(200);
    expect(prisma.subscriptionSeat.updateMany).toHaveBeenCalledTimes(1);
  },
);

test('lists only unexpired invitations intended for the verified account', async () => {
  prisma.systemUser.findUnique.mockResolvedValue({
    ...owner, id: 'member', email: 'member@example.com', emailVerified: true,
    subscriptionTier: 'individual_monthly',
  });
  prisma.subscriptionSeat.findMany.mockResolvedValue([seat({ acceptedAt: null, memberId: null })]);
  prisma.subscriptionSeat.findUnique.mockResolvedValue(null);
  const res = response();
  await listSeats({ user: { id: 'member' } }, res, jest.fn());
  expect(prisma.subscriptionSeat.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: {
      email: 'member@example.com', memberId: null, invitedAt: { gt: expect.any(Date) },
      OR: [{ invitedUserId: null }, { invitedUserId: 'member' }],
    },
  }));
  expect(res.json.mock.calls[0][0].returnData).toMatchObject({
    personalPlanBlocksAcceptance: true, invitations: [{ id: 'seat-1', expiresAt: expect.anything() }],
  });
});

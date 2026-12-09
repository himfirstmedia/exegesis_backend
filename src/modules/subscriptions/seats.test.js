import { getSeatEntitlement, notifyPlanInvitation } from './seats.js';
import { prisma } from '../../config/db.js';
import { emitToUser, REALTIME_EVENTS } from '../../realtime/index.js';
import { emailTemplates } from '../../utils/emailTemplates.js';
import { sendToUsers } from '../push/service.js';

jest.mock('../../config/db.js', () => ({
  prisma: {
    subscriptionSeat: { findUnique: jest.fn(), findMany: jest.fn() },
    systemUser: { findUnique: jest.fn() },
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
  memberId: 'member', acceptedAt: new Date(), owner, ...overrides,
});

beforeEach(() => jest.clearAllMocks());

test('returns inherited access for an accepted seat inside the paid capacity', async () => {
  prisma.subscriptionSeat.findUnique.mockResolvedValue(seat());
  prisma.subscriptionSeat.findMany.mockResolvedValue([{ id: 'seat-1' }]);
  await expect(getSeatEntitlement('member')).resolves.toEqual({
    subscriptionTier: 'family_monthly', accessExpiresAt: future,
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
    email: 'member@example.com', inviteId: 'seat-1', owner,
  });

  expect(emitToUser).toHaveBeenCalledWith('member', REALTIME_EVENTS.notificationNew, expect.objectContaining({
    title: 'Plan Owner invited you to the Family plan',
    data: expect.objectContaining({ screen: 'Sower', invite: 'seat-1', link: '/sower?invite=seat-1' }),
  }));
  const socketPayload = emitToUser.mock.calls[0][2];
  expect(sendToUsers).toHaveBeenCalledWith(['member'], {
    ...socketPayload, platforms: ['ios', 'android'],
  });
  expect(emailTemplates.planInvitation).toHaveBeenCalledWith(expect.objectContaining({
    ownerName: 'Plan Owner', planName: 'Family',
    inviteUrl: expect.stringContaining('/sower?invite=seat-1'),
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
    email: 'new@example.com', inviteId: 'seat-2', owner,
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
    email: 'member@example.com', inviteId: 'seat-3', owner,
  })).resolves.toBeUndefined();

  expect(prisma.message.create).toHaveBeenCalled();
  expect(sendToUsers).toHaveBeenCalledTimes(1);
});

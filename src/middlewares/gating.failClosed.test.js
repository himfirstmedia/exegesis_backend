jest.mock('../config/db.js', () => ({
  prisma: {
    systemUser: { findUnique: jest.fn() },
    subscriptionSeat: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn() },
  },
}));
import { prisma } from '../config/db.js';
import { requireTier, checkTier } from './gating.middleware.js';
const response = () => { const res = { status: jest.fn(), json: jest.fn() }; res.status.mockReturnValue(res); return res; };
beforeEach(() => jest.clearAllMocks());
test.each([
  ['free', null, false],
  ['individual', new Date(0), false],
  ['family_monthly', new Date(Date.now() + 60000), true],
  ['group', null, true],
])('licensed Bible checks %s even with admin role', async (subscriptionTier, accessExpiresAt, allowed) => {
  const res = response();
  const next = jest.fn();
  await requireTier('individual', { allowAdmin: false })({
    user: { id: 'u', userRole: 1 }, accountAccess: { subscriptionTier, accessExpiresAt },
  }, res, next);
  expect(next).toHaveBeenCalledTimes(allowed ? 1 : 0);
  if (!allowed) expect(res.status).toHaveBeenCalledWith(403);
});
test.each(['unknown', '__proto__', 'toString'])('unknown tier %s fails closed', async subscriptionTier => {
  prisma.systemUser.findUnique.mockResolvedValue({ subscriptionTier, accessExpiresAt: null });
  const res = response(); const next = jest.fn();
  await requireTier('legacy_sower')({ user: { id: 'u' } }, res, next);
  expect(res.status).toHaveBeenCalledWith(403); expect(next).not.toHaveBeenCalled();
});
test('invalid expiry fails closed and checkTier agrees', async () => {
  prisma.systemUser.findUnique.mockResolvedValue({ subscriptionTier: 'legacy_sower', accessExpiresAt: 'invalid' });
  const res = response(); const next = jest.fn(); const req = { user: { id: 'u' } };
  await requireTier('legacy_sower')(req, res, next);
  expect(res.status).toHaveBeenCalledWith(403); expect(next).not.toHaveBeenCalled();
  await checkTier('legacy_sower')(req, res, next);
  expect(req.hasSubscriptionAccess).toBe(false);
});
test('missing identity never reaches the database', async () => {
  const res = response(); const next = jest.fn();
  await requireTier('legacy_sower')({}, res, next);
  expect(res.status).toHaveBeenCalledWith(401); expect(prisma.systemUser.findUnique).not.toHaveBeenCalled();
});
test('known unexpired monthly tier retains access', async () => {
  prisma.systemUser.findUnique.mockResolvedValue({ subscriptionTier: 'individual_monthly', accessExpiresAt: null });
  const next = jest.fn();
  await requireTier('individual')({ user: { id: 'u' } }, response(), next);
  expect(next).toHaveBeenCalledTimes(1);
});
test('retired monthly tiers grant no paid access', async () => {
  prisma.systemUser.findUnique.mockResolvedValue({ subscriptionTier: 'covenant_sower_monthly', accessExpiresAt: null });
  const res = response(); const next = jest.fn();
  await requireTier('individual')({ user: { id: 'u' } }, res, next);
  expect(res.status).toHaveBeenCalledWith(403);
  expect(next).not.toHaveBeenCalled();
});

test('a newly accepted seat grants access after an old Individual entitlement expires', async () => {
  prisma.systemUser.findUnique.mockResolvedValue({ subscriptionTier: 'individual_monthly', accessExpiresAt: new Date(0) });
  prisma.subscriptionSeat.findUnique.mockResolvedValueOnce({
    id: 'seat', ownerId: 'owner', subscriptionId: 'sub', acceptedAt: new Date(),
    owner: {
      accountStatus: 'active', stripeSubscriptionId: 'sub', subscriptionTier: 'family_monthly',
      subscriptionSeatLimit: 5, accessExpiresAt: new Date(Date.now() + 60_000),
    },
  });
  prisma.subscriptionSeat.findMany.mockResolvedValueOnce([{ id: 'seat' }]);

  const next = jest.fn();
  await requireTier('individual')({ user: { id: 'u' } }, response(), next);
  expect(next).toHaveBeenCalledTimes(1);
});

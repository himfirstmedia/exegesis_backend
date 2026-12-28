import { prisma } from '../../../config/db.js';
import { finishReadingSetup, setupPreferences } from '../readerSetup.js';

jest.mock('../../../config/db.js', () => ({ prisma: {
  $transaction: jest.fn(),
  systemUser: { findUnique: jest.fn() },
  labSetupCompletion: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
  readingPlan: { findUnique: jest.fn() },
  dailyAssignment: { findFirst: jest.fn() },
  userPlanProgress: { findUnique: jest.fn(), upsert: jest.fn() },
} }));
const setup = { days: [1, 3, 5], reminder: 0, dailyVerse: null, encouragement: null, translation: 'Berean' };
const request = { expectedUserId: 'a', setup, bookName: 'John', chapter: 1, verseStart: 1 };
beforeEach(() => {
  jest.resetAllMocks();
  prisma.$transaction.mockImplementation(fn => fn(prisma));
  prisma.systemUser.findUnique.mockResolvedValue({ status: true, accountStatus: 'active', emailVerified: true });
});

test('requires a verified owner and rejects malformed selections before creating a receipt', async () => {
  expect((await finishReadingSetup('b', request, 'read')).status).toBe(409);
  expect((await finishReadingSetup('a', { ...request, chapter: 22 }, 'read')).status).toBe(400);
  expect(setupPreferences({ ...setup, days: [1, 2, 3, 4] }, 'lab')).toBeNull();
  expect(setupPreferences({ ...setup, days: [1, 1] }, 'plan')).toBeNull();
  expect(setupPreferences({ ...setup, reminder: 1440 }, 'read')).toBeNull();
  prisma.systemUser.findUnique.mockResolvedValue({ emailVerified: false });
  expect((await finishReadingSetup('a', request, 'read')).status).toBe(403);
  expect(prisma.labSetupCompletion.create).not.toHaveBeenCalled();
});

test('independent retries preserve one receipt and no session', async () => {
  expect((await finishReadingSetup('a', request, 'read')).status).toBe(200);
  const receipt = prisma.labSetupCompletion.create.mock.calls[0][0].data;
  expect(receipt).toMatchObject({ userId: 'a', path: 'read', preferences: { chapter: 1, reminder: 0 } });
  expect(receipt.firstSessionId).toBeUndefined();
  prisma.labSetupCompletion.findUnique.mockResolvedValue(receipt);
  expect((await finishReadingSetup('a', request, 'read')).status).toBe(200);
  expect(prisma.labSetupCompletion.update).not.toHaveBeenCalled();
  expect((await finishReadingSetup('a', { ...request, chapter: 2 }, 'read')).status).toBe(200);
  expect(prisma.labSetupCompletion.update).toHaveBeenCalledTimes(1);
  prisma.labSetupCompletion.findUnique.mockResolvedValue({ path: 'lab', firstSessionId: 'study' });
  expect((await finishReadingSetup('a', request, 'read')).status).toBe(409);
  expect(prisma.labSetupCompletion.create).toHaveBeenCalledTimes(1);
});

test('enrolls only when an assignment exists and preserves completed days on resume', async () => {
  const plan = { ...request, planId: 'JOHN-21', startDate: new Date().toISOString(), setup: { ...setup, readingsPerDay: 2 } };
  prisma.readingPlan.findUnique.mockResolvedValue({ isActive: true, totalDays: 21 });
  prisma.userPlanProgress.findUnique.mockResolvedValue({ completedDaysJson: '[1]', startDate: new Date() });
  expect((await finishReadingSetup('a', plan, 'plan')).status).toBe(400);
  expect(prisma.userPlanProgress.upsert).not.toHaveBeenCalled();
  expect(prisma.labSetupCompletion.create).not.toHaveBeenCalled();
  prisma.dailyAssignment.findFirst.mockResolvedValue({ dayNumber: 2, chaptersJson: '[{"book":"John","chapter":2}]' });
  const result = await finishReadingSetup('a', plan, 'plan');
  expect(result.data.assignment).toMatchObject({ day: 2, completed: 1 });
  expect(prisma.userPlanProgress.upsert.mock.calls[0][0].update).toEqual({ readingDays: setup.days, readingsPerDay: 2 });
});

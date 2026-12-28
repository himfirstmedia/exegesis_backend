import { prisma } from '../../config/db.js';
import { CANONICAL_BOOK_ORDER } from '../../constants/bible-books.js';

const chapters = [50,40,27,36,34,24,21,4,31,24,22,25,29,36,10,13,10,42,150,31,12,8,66,52,5,48,12,14,3,9,1,4,7,3,3,3,2,14,4,
  28,16,24,21,28,16,16,13,6,6,4,4,5,3,6,4,3,1,13,5,5,3,5,1,1,1,22];
export const validChapter = (book, chapter) => Number.isInteger(chapter) && chapter > 0 &&
  chapter <= chapters[CANONICAL_BOOK_ORDER.indexOf(book)];

const invalid = message => ({ status: 400, message });
const conflict = () => ({ status: 409, message: 'Setup changed. Please reload.' });
const validTime = n => n === null || (Number.isInteger(n) && n >= 0 && n < 1440);

export function setupPreferences(value, path) {
  if (!value || typeof value !== 'object') return null;
  const { translation, days, reminder, dailyVerse, encouragement } = value;
  if (typeof translation !== 'string' || !/^[\w.-]{1,100}$/.test(translation) ||
      !Array.isArray(days) || !days.length || days.length > (path === 'lab' ? 3 : 7) ||
      new Set(days).size !== days.length || days.some(d => !Number.isInteger(d) || d < 0 || d > 6) ||
      ![reminder, dailyVerse, encouragement].every(validTime)) return null;
  return { translation, days, reminder, dailyVerse, encouragement };
}

export async function verifiedReader(db, userId) {
  const user = await db.systemUser.findUnique({
    where: { id: userId }, select: { emailVerified: true, status: true, accountStatus: true },
  });
  return user?.emailVerified && user.status && user.accountStatus === 'active';
}

// The plan caller must come through the existing tier-protected /reading-plans/start route.
export async function finishReadingSetup(userId, body, path) {
  if (!userId || body?.expectedUserId !== userId) return conflict();
  const preferences = setupPreferences(body.setup, path);
  if (!preferences) return invalid('Invalid reading preferences');
  if (path === 'read') {
    const { bookName, chapter, verseStart } = body;
    if (!validChapter(bookName, chapter) ||
        !Number.isInteger(verseStart) || verseStart < 1 || verseStart > 176) return invalid('Invalid starting passage');
    Object.assign(preferences, { bookName, chapter, verseStart });
  } else if (path === 'plan') {
    if (typeof body.planId !== 'string' || !body.planId.trim() || body.planId.length > 160 ||
        typeof body.startDate !== 'string' || !Number.isFinite(Date.parse(body.startDate)) ||
        new Date(body.startDate).toISOString() !== body.startDate) return invalid('Invalid reading plan or start date');
    const readingsPerDay = body.setup.readingsPerDay ?? 1;
    if (![1, 2, 3].includes(readingsPerDay)) return invalid('Invalid daily reading amount');
    Object.assign(preferences, { planId: body.planId, readingsPerDay });
  } else return invalid('Invalid path');
  try {
    return await prisma.$transaction(async db => {
      if (!await verifiedReader(db, userId)) return { status: 403, message: 'Verify your account first' };
      const previous = await db.labSetupCompletion.findUnique({ where: { userId } });
      if (previous?.firstSessionId || previous?.path === 'lab') return conflict();
      const changed = previous && (previous.path !== path || Object.keys(preferences).some(key =>
        JSON.stringify(previous.preferences?.[key]) !== JSON.stringify(preferences[key])));
      let assignment;
      if (path === 'plan') {
        const { planId } = body;
        const plan = await db.readingPlan.findUnique({
          where: { planId }, select: { isActive: true, totalDays: true, title: true },
        });
        if (!plan?.isActive) return invalid('This plan is unavailable');
        const where = { userId_planId: { userId, planId } };
        const progress = await db.userPlanProgress.findUnique({ where });
        if (!progress && Math.abs(Date.parse(body.startDate) - Date.now()) > 32 * 86400000) {
          return invalid('Choose a start date within the next month');
        }
        const completed = JSON.parse(progress?.completedDaysJson || '[]');
        const day = await db.dailyAssignment.findFirst({
          where: { planId, dayNumber: { gte: 1, lte: plan.totalDays, notIn: completed } },
          orderBy: { dayNumber: 'asc' }, select: { dayNumber: true, chaptersJson: true },
        });
        if (!day || progress?.isCompleted) return invalid('No readings available for this plan');
        let chapters;
        try { chapters = JSON.parse(day.chaptersJson); } catch { return invalid('Invalid reading assignment'); }
        const first = chapters?.[0];
        const chapter = Number(first?.chapter ?? first?.startChapter);
        if (!Array.isArray(chapters) || !validChapter(first?.book, chapter)) {
          return invalid('This assignment has no readable chapter');
        }
        const startDate = progress?.startDate ?? new Date(body.startDate);
        assignment = { planId, title: plan.title, totalDays: plan.totalDays, completed: completed.length,
          day: day.dayNumber, chapters, startDate: startDate.toISOString() };
        if (!previous || changed || !progress) await db.userPlanProgress.upsert({
          where, update: { readingDays: preferences.days, readingsPerDay: preferences.readingsPerDay },
          create: { userId, planId, startDate, readingDays: preferences.days, readingsPerDay: preferences.readingsPerDay, completedDaysJson: '[]', createdBy: userId },
        });
      }
      if (!previous) await db.labSetupCompletion.create({ data: { userId, path, preferences } });
      else if (changed) await db.labSetupCompletion.update({ where: { userId }, data: { path, preferences } });
      return { status: 200, message: 'Reading setup saved', data: { userId, path, assignment } };
    }, { isolationLevel: 'Serializable' });
  } catch (error) {
    if (['P2034', 'P2002'].includes(error?.code)) return conflict();
    throw error;
  }
}

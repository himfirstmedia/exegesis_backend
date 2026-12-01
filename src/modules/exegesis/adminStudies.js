import { randomUUID } from 'node:crypto';
import { prisma } from '../../config/db.js';
import { canonicalBook, same } from '../shared-study/normalization.js';
import { getVerses } from '../bible-translations/service.js';
import { assignmentChapters, assignmentContains, catalogPassages, studyPlanId } from './catalog.js';

const pathways = ['reading-plan', 'book-by-book', 'topical', 'survey'];
const planSelect = {
  planId: true, title: true, description: true, totalDays: true, isActive: true,
  dailyAssignments: { select: { dayNumber: true, chaptersJson: true }, orderBy: { dayNumber: 'asc' } },
};

export class LabStudyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const text = value => typeof value === 'string' ? value.trim() : '';
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const statusOf = row => row.active ? 'published' : row.archivedAt ? 'archived' : 'draft';
const options = { isolationLevel: 'Serializable' };

async function findStudy(db, id) {
  if (!text(id)) throw new LabStudyError(400, 'Study ID is required.');
  const study = await db.labStudy.findUnique({ where: { id } });
  if (!study) throw new LabStudyError(404, 'Lab study not found.');
  return study;
}

function readPlan(db, planId) {
  return db.readingPlan.findUnique({ where: { planId }, select: planSelect });
}

function planView(plan) {
  if (!plan) return null;
  const { dailyAssignments, ...meta } = plan;
  return { ...meta, days: dailyAssignments.map(day => ({
    dayNumber: day.dayNumber,
    chapters: assignmentChapters(day).map(row => ({ book: row.book, chapter: Number(row.chapter) })),
  })) };
}

function studyView(row, plan) {
  const { id, pathway, title, purpose, scope, revision } = row;
  const sessions = catalogPassages(row).map((session, index) => {
    const assignment = plan?.dailyAssignments.find(day => day.dayNumber === index + 1);
    const chapters = assignmentChapters(assignment);
    const assignedReading = chapters.map(chapter => `${chapter.book} ${chapter.chapter}`).join(', ');
    return { ...session, ...(plan && { assignedReading }) };
  });
  return {
    id, pathway, title: plan?.title ?? title, purpose: plan?.description || purpose, scope, revision,
    status: statusOf(row), readingPlanId: studyPlanId(row), sessions, plan: planView(plan),
  };
}

export async function listStudies(body) {
  const query = text(body.query);
  const page = positiveInt(body.page) && body.page <= 1000000 ? body.page : 1;
  const pageSize = 25;
  const filters = {
    draft: { active: false, archivedAt: null },
    published: { active: true },
    archived: { active: false, archivedAt: { not: null } },
  };
  const matchingPlans = query ? await prisma.readingPlan.findMany({
    where: { title: { contains: query, mode: 'insensitive' } }, select: { planId: true },
  }) : [];
  const where = {
    ...(pathways.includes(body.pathway) && { pathway: body.pathway }),
    ...(Object.hasOwn(filters, body.status) && filters[body.status]),
    ...(query && { OR: [
      { title: { contains: query, mode: 'insensitive' } },
      { readingPlanId: { in: matchingPlans.map(plan => plan.planId) } },
    ] }),
  };
  const [rows, total] = await Promise.all([
    prisma.labStudy.findMany({
      where,
      orderBy: [
        { updatedOn: { sort: 'desc', nulls: 'last' } },
        { createdOn: { sort: 'desc', nulls: 'last' } },
        { title: 'asc' },
        { id: 'asc' },
      ],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.labStudy.count({ where }),
  ]);
  const linkedPlans = await prisma.readingPlan.findMany({
    where: { planId: { in: rows.map(studyPlanId).filter(Boolean) } },
    select: { planId: true, title: true },
  });
  return { total, pageSize, items: rows.map(row => ({
    id: row.id, title: linkedPlans.find(plan => plan.planId === studyPlanId(row))?.title ?? row.title,
    pathway: row.pathway, status: statusOf(row), sessionCount: catalogPassages(row).length,
    firstPassage: catalogPassages(row)[0]?.reference ?? null,
  })) };
}

export async function getStudy(body) {
  const row = await findStudy(prisma, body.studyId);
  const planId = studyPlanId(row);
  return studyView(row, planId ? await readPlan(prisma, planId) : null);
}

export async function getReadingPlans(body) {
  if (text(body.planId)) return planView(await readPlan(prisma, body.planId));
  return prisma.readingPlan.findMany({
    where: { isActive: true, title: { contains: text(body.query), mode: 'insensitive' } },
    select: { planId: true, title: true },
    orderBy: [{ title: 'asc' }, { planId: 'asc' }], take: 30,
  });
}

function normalizePassages(input) {
  if (!Array.isArray(input) || input.length > 365) throw new LabStudyError(400, 'Enter up to 365 sessions.');
  return input.map((item, index) => {
    const bookName = canonicalBook(item?.bookName);
    const { chapter, verseStart, verseEnd } = item ?? {};
    if (!bookName || ![chapter, verseStart, verseEnd].every(positiveInt) || chapter > 150 || verseEnd < verseStart || verseEnd > 176) {
      throw new LabStudyError(400, `Session ${index + 1}: enter a valid passage in one chapter.`);
    }
    const range = verseStart === verseEnd ? verseStart : `${verseStart}–${verseEnd}`;
    return { bookName, chapter, verseStart, verseEnd, reference: `${bookName} ${chapter}:${range}` };
  });
}

async function validateVerses(sessions) {
  const chapters = new Map();
  for (const [index, passage] of sessions.entries()) {
    const { bookName, chapter, verseStart, verseEnd } = passage;
    const key = `${bookName}:${chapter}`;
    if (!chapters.has(key)) {
      try {
        const { verses } = await getVerses('Berean', bookName, chapter);
        chapters.set(key, new Set(verses.map(verse => Number(verse.verseNumber))));
      } catch (error) {
        if (/not found/i.test(error.message)) throw new LabStudyError(400, `Session ${index + 1}: chapter not found.`);
        throw error;
      }
    }
    const verseNumbers = chapters.get(key);
    if (!verseNumbers.has(verseStart) || !verseNumbers.has(verseEnd)) {
      throw new LabStudyError(400, `Session ${index + 1}: the verse range is outside the chapter.`);
    }
  }
}

function validateAssignment(plan, passage, index) {
  const day = plan?.dailyAssignments.find(assignment => assignment.dayNumber === index + 1);
  if (!plan?.isActive || !assignmentContains(assignmentChapters(day), passage)) {
    throw new LabStudyError(400, `Session ${index + 1}: choose a chapter assigned to day ${index + 1} of an active reading plan.`);
  }
}

export async function saveStudy(body) {
  const pathway = body.pathway;
  if (!pathways.includes(pathway)) throw new LabStudyError(400, 'Choose a study pathway.');
  const readingPlanId = pathway === 'reading-plan' ? text(body.readingPlanId) : null;
  const sessions = normalizePassages(body.sessions);
  const scope = text(body.scope);
  if (pathway === 'book-by-book' && new Set(sessions.map(passage => passage.bookName)).size > 1) {
    throw new LabStudyError(400, 'Book by Book sessions must all use the same Bible book.');
  }
  if (body.publish === true && body.studyId == null) throw new LabStudyError(400, 'Save a draft before publishing.');
  const current = body.studyId == null ? null : await findStudy(prisma, body.studyId);
  if (current && (current.revision !== body.revision || current.archivedAt)) {
    throw new LabStudyError(409, 'This study has changed or was archived. Reopen it before saving.');
  }
  const previousSessions = current ? normalizePassages(catalogPassages(current)) : [];
  const sameVerses = current && same(previousSessions.slice(0, sessions.length), sessions);
  // Readers' progress is keyed by position. Keep the remaining sessions at their
  // original positions, even when an admin trims the end of the sequence.
  if (current?.active && (current.pathway !== pathway || studyPlanId(current) !== readingPlanId ||
    !sessions.length || sessions.slice(0, previousSessions.length).some(({ bookName, chapter }, index) =>
      bookName !== previousSessions[index].bookName || chapter !== previousSessions[index].chapter))) {
    throw new LabStudyError(409, 'For a published study, edit verse ranges or add or remove sessions at the end. Keep at least one session, or copy the study to a new draft to change the sequence or pathway.');
  }
  if (!sameVerses || body.publish === true) await validateVerses(sessions);
  return prisma.$transaction(async db => {
    if (current?.active && sessions.length > previousSessions.length && await db.exegesisSession.findFirst({
      where: { labStudyId: current.id, labStudyPosition: { gte: previousSessions.length, lt: sessions.length } },
      select: { id: true },
    })) {
      throw new LabStudyError(409, 'A removed session at this position has saved reader progress. Copy the study to a new draft to add more sessions.');
    }
    const plan = readingPlanId ? await readPlan(db, readingPlanId) : null;
    if (readingPlanId && !plan) throw new LabStudyError(400, 'The selected reading plan no longer exists.');
    const title = pathway === 'reading-plan' ? text(plan?.title) : text(body.title);
    const purpose = pathway === 'reading-plan' ? text(plan?.description) || text(body.purpose) : text(body.purpose);
    if (pathway === 'reading-plan' ? !plan : !title) {
      throw new LabStudyError(400, pathway === 'reading-plan' ? 'Choose a reading plan.' : 'Enter a study title.');
    }
    if ((pathway !== 'reading-plan' && title.length > 160) || scope.length > 2000 || text(body.purpose).length > 2000) {
      throw new LabStudyError(400, 'The title, purpose, or scope is too long.');
    }
    const active = Boolean(current?.active || body.publish === true);
    if (active && (!sessions.length || !scope || !purpose)) {
      throw new LabStudyError(400, 'Enter a purpose, scope, and at least one session before publishing.');
    }
    if (active && pathway === 'reading-plan') {
      if (sessions.length > plan.totalDays) throw new LabStudyError(400, 'The linked plan has fewer days than this study.');
      sessions.forEach((passage, index) => validateAssignment(plan, passage, index));
    }
    const fields = { pathway, title, purpose, scope, sessions, readingPlanId, active };
    const saved = current
      ? await db.labStudy.update({
        where: { id: current.id, revision: current.revision }, data: { ...fields, revision: { increment: 1 } },
      })
      : await db.labStudy.create({ data: { ...fields, id: randomUUID() } });
    return studyView(saved, plan);
  }, options);
}

export async function archiveStudy(body) {
  return prisma.$transaction(async db => {
    const current = await findStudy(db, body.studyId);
    if (current.revision !== body.revision || !current.active) {
      throw new LabStudyError(409, 'This study has changed. Reopen it before archiving.');
    }
    await db.labStudy.update({
      where: { id: current.id, revision: current.revision },
      data: { active: false, archivedAt: new Date(), revision: { increment: 1 } },
    });
    return { id: current.id };
  }, options);
}

export async function deleteStudy(body) {
  return prisma.$transaction(async db => {
    const current = await findStudy(db, body.studyId);
    if (current.revision !== body.revision) {
      throw new LabStudyError(409, 'This study has changed. Reopen it before deleting.');
    }
    const sessionCount = await db.exegesisSession.count({ where: { labStudyId: current.id } });
    if (sessionCount) {
      throw new LabStudyError(409, 'Readers have sessions saved for this study. Archive it instead.');
    }
    const deleted = await db.labStudy.deleteMany({ where: { id: current.id, revision: current.revision } });
    if (!deleted.count) throw new LabStudyError(409, 'This study has changed. Reopen it before deleting.');
    return { id: current.id };
  }, options);
}

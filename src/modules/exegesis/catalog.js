import { prisma } from '../../config/db.js';
import { canonicalBook } from '../shared-study/normalization.js';

export const catalogPassages = study => Array.isArray(study?.sessions) ? study.sessions : [];
export const studyPlanId = study => study.pathway === 'reading-plan' ? study.readingPlanId ?? study.id : null;

export function assignmentChapters(assignment) {
  try {
    const chapters = JSON.parse(assignment?.chaptersJson ?? '[]');
    return Array.isArray(chapters) ? chapters.filter(row => typeof row?.book === 'string' && Number.isInteger(Number(row.chapter))) : [];
  } catch {
    return [];
  }
}

export function assignmentContains(chapters, passage) {
  const book = canonicalBook(passage.bookName);
  return Boolean(book) && chapters.some(row =>
    canonicalBook(row.book) === book && Number(row.chapter) === Number(passage.chapter)
  );
}

export async function listLabStudies(userId) {
  const studies = await prisma.labStudy.findMany({ where: { active: true }, orderBy: { id: 'asc' } });
  const [progress, plans] = await Promise.all([prisma.exegesisSession.findMany({
    where: {
      userId, labStudyId: { in: studies.map(s => s.id) },
      OR: [{ currentStage: 'completed' }, { completed: false }],
    },
    distinct: ['labStudyId', 'labStudyPosition', 'completed'],
    select: { labStudyId: true, labStudyPosition: true, completed: true },
  }), prisma.readingPlan.findMany({
    where: { planId: { in: studies.map(studyPlanId).filter(Boolean) }, isActive: true },
    select: { planId: true, title: true, description: true, dailyAssignments: {
      orderBy: { dayNumber: 'asc' }, select: { dayNumber: true, chaptersJson: true },
    } },
  })]);
  return studies.flatMap(({ active: _active, readingPlanId, archivedAt: _archivedAt, revision: _revision,
    createdOn: _createdOn, updatedOn: _updatedOn, ...study }) => {
    const plan = plans.find(item => item.planId === studyPlanId({ ...study, readingPlanId }));
    if (study.pathway === 'reading-plan' && !plan) return [];
    const sessions = catalogPassages(study).map((session, index) => {
      if (!plan) return session;
      const assignment = plan.dailyAssignments.find(day => day.dayNumber === index + 1);
      const chapters = assignmentChapters(assignment);
      if (!assignmentContains(chapters, session)) return null;
      return { ...session, assignedReading: chapters.map(row => `${row.book} ${row.chapter}`).join(', ') };
    });
    if (sessions.some(session => !session)) return [];
    if (!sessions.length) return [];
    const studyProgress = progress.filter(row => row.labStudyId === study.id &&
      Number.isInteger(row.labStudyPosition) && row.labStudyPosition >= 0 && row.labStudyPosition < sessions.length);
    const completedPositions = studyProgress.filter(row => row.completed).map(row => row.labStudyPosition);
    const inProgressPositions = studyProgress.filter(row => !row.completed && !completedPositions.includes(row.labStudyPosition))
      .map(row => row.labStudyPosition);
    return [{ ...study, ...(plan ? { title: plan.title, purpose: plan.description || study.purpose } : {}),
      sessions, firstPassage: sessions[0], completedPositions, inProgressPositions }];
  });
}

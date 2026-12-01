export function publishedLabStudies(db, planId) {
  return db.labStudy.findMany({
    where: { pathway: 'reading-plan', active: true, OR: [{ readingPlanId: planId }, { id: planId, readingPlanId: null }] },
    select: { title: true, sessions: true },
  });
}

export const labPlanConflict = studies => ({
  status: 409,
  message: `This change would break published Lab studies: ${studies.map(study => study.title).join(', ')}. Archive those studies or keep their assignments.`,
});

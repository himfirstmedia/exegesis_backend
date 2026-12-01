import { prisma } from '../../../config/db.js';
import { getVerses } from '../../bible-translations/service.js';
import { deleteStudy, saveStudy } from '../adminStudies.js';

jest.mock('../../../config/db.js', () => {
  const db = {
    labStudy: { findUnique: jest.fn(), deleteMany: jest.fn(), update: jest.fn() },
    exegesisSession: { count: jest.fn(), findFirst: jest.fn() },
  };
  db.$transaction = jest.fn(callback => callback(db));
  return { prisma: db };
});

jest.mock('../../bible-translations/service.js', () => ({ getVerses: jest.fn() }));

beforeEach(() => {
  jest.clearAllMocks();
  prisma.labStudy.findUnique.mockResolvedValue({ id: 'study-1', revision: 4 });
});

test('deletes a study only when the revision matches and no reader session uses it', async () => {
  prisma.exegesisSession.count.mockResolvedValue(0);
  prisma.labStudy.deleteMany.mockResolvedValue({ count: 1 });

  expect(await deleteStudy({ studyId: 'study-1', revision: 4 })).toEqual({ id: 'study-1' });
  expect(prisma.labStudy.deleteMany).toHaveBeenCalledWith({ where: { id: 'study-1', revision: 4 } });
});

test('refuses to delete a study that readers have started', async () => {
  prisma.exegesisSession.count.mockResolvedValue(1);

  await expect(deleteStudy({ studyId: 'study-1', revision: 4 })).rejects.toMatchObject({
    status: 409, message: expect.stringContaining('Archive it instead'),
  });
  expect(prisma.labStudy.deleteMany).not.toHaveBeenCalled();
});

test('refuses to delete a stale study', async () => {
  prisma.exegesisSession.count.mockResolvedValue(0);

  await expect(deleteStudy({ studyId: 'study-1', revision: 3 })).rejects.toMatchObject({ status: 409 });
  expect(prisma.labStudy.deleteMany).not.toHaveBeenCalled();
});

const published = {
  id: 'study-1', active: true, revision: 4, pathway: 'book-by-book',
  title: 'John', purpose: 'Explore John', scope: 'John 1–2',
  sessions: [{ bookName: 'John', chapter: 1, verseStart: 1, verseEnd: 3 }],
};

test('updates the verse range of a published session in place', async () => {
  prisma.labStudy.findUnique.mockResolvedValue(published);
  getVerses.mockResolvedValue({ verses: [1, 2, 3, 4].map(verseNumber => ({ verseNumber })) });
  prisma.labStudy.update.mockImplementation(async ({ data }) => ({ ...published, ...data, revision: 5 }));

  const result = await saveStudy({ ...published, studyId: published.id,
    sessions: [{ ...published.sessions[0], verseStart: 2, verseEnd: 4 }],
  });

  expect(getVerses).toHaveBeenCalledWith('Berean', 'John', 1);
  expect(prisma.labStudy.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: published.id, revision: 4 },
  }));
  expect(result).toMatchObject({
    status: 'published', revision: 5, sessions: [{ reference: 'John 1:2–4' }],
  });
});

test('removes sessions from the end of a published study without changing the remaining passage', async () => {
  prisma.labStudy.findUnique.mockResolvedValue({
    ...published, sessions: [...published.sessions, { bookName: 'John', chapter: 2, verseStart: 1, verseEnd: 3 }],
  });
  prisma.labStudy.update.mockImplementation(async ({ data }) => ({ ...published, ...data, revision: 5 }));

  const result = await saveStudy({ ...published, studyId: published.id });

  expect(result).toMatchObject({ status: 'published', sessions: [{ reference: 'John 1:1–3' }] });
  expect(getVerses).not.toHaveBeenCalled();
});

test.each([
  { change: 'minimum session count', sessions: [] },
  { change: 'chapter', sessions: [{ ...published.sessions[0], chapter: 2 }] },
])(
  'rejects changes to the published $change',
  async ({ sessions }) => {
    prisma.labStudy.findUnique.mockResolvedValue(published);
    await expect(saveStudy({ ...published, studyId: published.id, sessions })).rejects.toMatchObject({ status: 409 });
    expect(prisma.labStudy.update).not.toHaveBeenCalled();
  },
);

test.each([
  { priorSession: null, allowed: true },
  { priorSession: { id: 'reader-session' }, allowed: false },
])('checks saved reader progress before appending (allowed: $allowed)', async ({ priorSession, allowed }) => {
  prisma.labStudy.findUnique.mockResolvedValue(published);
  prisma.exegesisSession.findFirst.mockResolvedValue(priorSession);
  getVerses.mockResolvedValue({ verses: [1, 2, 3].map(verseNumber => ({ verseNumber })) });
  prisma.labStudy.update.mockImplementation(async ({ data }) => ({ ...published, ...data, revision: 5 }));
  const result = saveStudy({ ...published, studyId: published.id,
    sessions: [...published.sessions, { ...published.sessions[0], chapter: 2 }],
  });
  if (allowed) {
    await expect(result).resolves.toMatchObject({
      status: 'published', sessions: [{ reference: 'John 1:1–3' }, { reference: 'John 2:1–3' }],
    });
  } else {
    await expect(result).rejects.toMatchObject({ status: 409 });
    expect(prisma.labStudy.update).not.toHaveBeenCalled();
  }
  expect(prisma.exegesisSession.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: { labStudyId: published.id, labStudyPosition: { gte: 1, lt: 2 } },
  }));
});

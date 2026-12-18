jest.mock('stripe', () => ({ __esModule: true, default: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../../config/db.js', () => ({ prisma: {
  dailyVerse: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn() },
  dailyDevotion: { findFirst: jest.fn() },
  $transaction: jest.fn(),
} }));
jest.mock('../../services/cacheService.js', () => ({ cache: { del: jest.fn().mockResolvedValue(undefined), set: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../../utils/emailTemplates.js', () => ({ __esModule: true, default: {} }));
jest.mock('../bible-translations/service.js', () => ({ getVerse: jest.fn() }));
jest.mock('../shared-study/client.js', () => ({
  sharedStudyReaders: jest.fn(),
  writeDailyContent: jest.fn(),
}));
jest.mock('../shared-study/repository.js', () => ({
  SharedStudyError: class SharedStudyError extends Error {
    constructor(message, issues = [], status = 409) {
      super(message);
      this.status = status;
      this.issues = issues;
    }
  },
  writeStudy: jest.fn().mockResolvedValue(null),
  hydrateStudies: jest.requireActual('../shared-study/repository.js').hydrateStudies,
}));

const { prisma } = require('../../config/db.js');
const { cache } = require('../../services/cacheService.js');
const { getVerse } = require('../bible-translations/service.js');
const { addDailyVerse, addDailyDevotion, checkDailyVerseDate, getAllDailyVerses } = require('./service.js');
const { addVerseExplanation, fetchVerseTextWithFallback, getVerseExplanationForEdit } = require('../bible/service.js');
const { validVerseRange, verseEndData } = require('../../utils/verseRange.js');

beforeEach(() => {
  jest.clearAllMocks();
  prisma.dailyVerse.create.mockImplementation(async ({ data }) => ({ id: 1n, ...data }));
  prisma.dailyVerse.update.mockImplementation(async ({ data }) => ({ id: 1n, ...data }));
  prisma.dailyVerse.findUnique.mockResolvedValue(null);
  prisma.dailyVerse.findFirst.mockResolvedValue(null);
  getVerse.mockImplementation(async (_version, _book, _chapter, verse) => ({ text: `Verse ${verse}` }));
});

const verse = { bookName: 'Genesis', chapter: 3, verseNumber: 6, verseEnd: 10, displayDate: '2026-11-18', explanation: 'Explanation' };

test('a daily verse saved with takeaways returns them intact when loaded by ID', async () => {
  const takeaways = JSON.stringify(['One\nSecond paragraph', 'Two', 'Three']);
  await addDailyVerse({ ...verse, takeaways }, 'admin-1');
  const saved = prisma.dailyVerse.create.mock.results[0].value;
  prisma.dailyVerse.findMany.mockResolvedValueOnce([await saved]);
  prisma.dailyVerse.count.mockResolvedValueOnce(1);
  const result = await getAllDailyVerses({ id: 1, size: 1 });
  expect(prisma.dailyVerse.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 1n }, take: 1 }));
  expect(result.data.content[0]).toMatchObject({ id: 1, takeaways });
});

test.each(['[]', '9223372036854775808', 0, -1, 1.5])('rejects an invalid daily verse ID (%s) before querying', async id => {
  expect(await getAllDailyVerses({ id, size: 1 })).toMatchObject({ status: 400 });
  expect(prisma.dailyVerse.findMany).not.toHaveBeenCalled();
});

test.each([undefined, 9])('daily verse create/edit preserves range (id: %s)', async id => {
  const result = await addDailyVerse({ ...verse, id }, 'admin-1');
  expect(result.status).toBe(200);
  expect(Number(result.data.verseEnd)).toBe(10);
  expect((id ? prisma.dailyVerse.update : prisma.dailyVerse.create)).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ verseNumber: 6n, verseEnd: 10n }) }));
});

test('daily verse create/edit writes directly to prisma without touching shared study', async () => {
  await addDailyVerse({ ...verse, id: 9 }, 'admin-1');
  expect(prisma.dailyVerse.update).toHaveBeenCalled();
  // shared-study layer must not be involved
  const { writeStudy } = require('../shared-study/repository.js');
  expect(writeStudy).not.toHaveBeenCalled();
});

test('daily verse edits patch only changed fields and skip unchanged saves', async () => {
  const { parseLocalDate } = require('../../utils/dates.js');
  const current = {
    id: 9n, bookName: 'Genesis', chapter: 3n, verseNumber: 6n, verseEnd: 10n,
    bibleVersion: 'KJV', displayDate: parseLocalDate(verse.displayDate), displayTime: null,
    explanation: verse.explanation, isPublished: true,
  };
  prisma.dailyVerse.findUnique.mockResolvedValue(current);
  await addDailyVerse({ ...verse, id: 9 }, 'admin-1');
  expect(prisma.dailyVerse.update).not.toHaveBeenCalled();
  expect(cache.del).not.toHaveBeenCalled();

  await addDailyVerse({ ...verse, id: 9, explanation: 'Changed' }, 'admin-1');
  expect(prisma.dailyVerse.update).toHaveBeenCalledWith({
    where: { id: 9n }, data: { explanation: 'Changed', updatedBy: 'admin-1' },
  });
});

test('rejects a daily verse when another verse already occupies the date', async () => {
  prisma.dailyVerse.findFirst.mockResolvedValueOnce({
    id: 42n, displayDate: new Date('2026-11-18T00:00:00Z'),
    bookName: 'John', chapter: 3n, verseNumber: 16n,
  });
  const result = await addDailyVerse(verse, 'admin-1');
  expect(result.status).toBe(409);
  expect(result.data.conflicts[0]).toMatchObject({
    type: 'date',
    existing: { id: 42, bookName: 'John', chapter: 3, verseNumber: 16 },
  });
  expect(prisma.dailyVerse.create).not.toHaveBeenCalled();
});

test('editing a verse excludes its own id from the date-conflict check', async () => {
  const result = await addDailyVerse({ ...verse, id: 9 }, 'admin-1');
  expect(result.status).toBe(200);
  expect(prisma.dailyVerse.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: { not: 9n } }),
  }));
});

test('editing a verse without moving its date skips the conflict check', async () => {
  prisma.dailyVerse.findUnique.mockResolvedValueOnce({
    id: 9n, displayDate: new Date('2026-11-18T00:00:00Z'),
    bookName: 'Genesis', chapter: 3n, verseNumber: 6n,
  });
  const result = await addDailyVerse({ ...verse, id: 9 }, 'admin-1');
  expect(result.status).toBe(200);
  expect(prisma.dailyVerse.findFirst).not.toHaveBeenCalled();
});

test('preflight date check returns the existing verse for a taken date', async () => {
  prisma.dailyVerse.findFirst.mockResolvedValueOnce({
    id: 42n, displayDate: new Date('2026-11-18T00:00:00Z'),
    bookName: 'John', chapter: 3n, verseNumber: 16n,
  });
  const result = await checkDailyVerseDate({ date: '2026-11-18', excludeId: 9 });
  expect(result.status).toBe(200);
  expect(result.data.existing).toMatchObject({
    id: 42, bookName: 'John', chapter: 3, verseNumber: 16,
  });
  expect(prisma.dailyVerse.findFirst).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: { not: 9n } }),
  }));
});

test('preflight date check reports a free date', async () => {
  const result = await checkDailyVerseDate({ date: '2026-11-18' });
  expect(result.status).toBe(200);
  expect(result.data.existing).toBeNull();
});

test('rejects a daily devotion when another devotion already occupies the date', async () => {
  prisma.dailyDevotion.findFirst.mockResolvedValueOnce({
    id: 4n, displayDate: new Date('2026-11-18T00:00:00Z'),
    title: 'Existing devotion', content: 'Body',
  });
  const result = await addDailyDevotion({
    title: 'New devotion', explanation: 'New body', reflectionQuestions: ['Question?'], prayer: 'Amen',
    practicalApplications: ['Act'], learningPoints: ['One', 'Two', 'Three'], displayDate: '2026-11-18',
  }, 'admin-1');
  expect(result.status).toBe(409);
  expect(result.data.conflicts[0]).toMatchObject({
    type: 'date', existing: { id: 4, title: 'Existing devotion' },
  });
  const { writeDailyContent } = require('../shared-study/client.js');
  expect(writeDailyContent).not.toHaveBeenCalled();
});

test('stores the structured devotional fields and exactly three learning points', async () => {
  const { writeDailyContent } = require('../shared-study/client.js');
  writeDailyContent.mockImplementationOnce(async (_client, _model, request) => ({ id: 8n, ...request.data }));
  const result = await addDailyDevotion({
    title: 'The Church Must Take Holiness Seriously',
    explanation: 'Paul calls the church to humble, restorative accountability.',
    reflectionQuestions: ['What needs correction in my own life?'],
    prayer: 'Father, give us truth, grace, and humility. Amen.',
    practicalApplications: ['Examine your own life before criticizing culture.'],
    learningPoints: ['Unbelievers need the gospel.', 'The church must pursue holiness.', 'Correction should seek restoration.'],
    displayDate: '2026-11-19',
  }, 'admin-1');
  expect(result.status).toBe(200);
  expect(result.data).toMatchObject({
    explanation: 'Paul calls the church to humble, restorative accountability.',
    prayer: 'Father, give us truth, grace, and humility. Amen.',
  });
  expect(JSON.parse(result.data.reflectionQuestions)).toHaveLength(1);
  expect(JSON.parse(result.data.learningPoints)).toHaveLength(3);
  expect(result.data).not.toHaveProperty('content');
  expect(result.data).not.toHaveProperty('takeaways');
});

test('rejects a devotion unless it has exactly three learning points', async () => {
  const result = await addDailyDevotion({
    title: 'Devotion', explanation: 'Body', reflectionQuestions: ['Question?'],
    prayer: 'Amen.', practicalApplications: ['Act'], learningPoints: ['Only one'],
    displayDate: '2026-11-19',
  }, 'admin-1');
  expect(result).toMatchObject({ status: 400, message: 'learningPoints must contain exactly three items' });
});

test.each([
  { bookName: 'John' },
  { bookName: 'John', chapter: 3 },
  { chapter: 3, verseNumber: 16 },
])('rejects an incomplete devotion Bible reference: %p', async reference => {
  const result = await addDailyDevotion({
    title: 'Devotion', content: 'Body', displayDate: '2026-11-18', ...reference,
  }, 'admin-1');
  expect(result).toMatchObject({
    status: 400,
    message: 'bookName, chapter, and verseNumber must be provided together',
  });
  const { writeDailyContent } = require('../shared-study/client.js');
  expect(writeDailyContent).not.toHaveBeenCalled();
});

test.each([[10, 6], ['6-10', undefined], [0, 10], [6, 177]])('rejects invalid range %s-%s before database writes', async (start, end) => {
  expect((await addDailyVerse({ ...verse, verseNumber: start, verseEnd: end }, 'admin-1')).status).toBe(400);
  expect(prisma.dailyVerse.create).not.toHaveBeenCalled();
});

test('old clients do not accidentally clear an existing range', () => {
  expect(validVerseRange(6, undefined)).toBe(true);
  expect(verseEndData(undefined)).toEqual({});
  expect(verseEndData(null)).toEqual({ verseEnd: null });
});

test('range reader returns the complete text, not just the starting verse', async () => {
  const result = await fetchVerseTextWithFallback('BSB', 'Genesis', 3, 6, 10);
  expect(result).toEqual({ translation: 'BSB', text: '6. Verse 6\n7. Verse 7\n8. Verse 8\n9. Verse 9\n10. Verse 10' });
  expect(getVerse).toHaveBeenCalledTimes(5);
});

test('explanations store the main range and cross-reference ranges', async () => {
  const table = () => ({ deleteMany: jest.fn().mockResolvedValue({}), createMany: jest.fn().mockResolvedValue({}) });
  const tx = {
    verseExplanation: {
      upsert: jest.fn().mockImplementation(async ({ create }) => ({ id: 1n, ...create })),
      findUnique: jest.fn().mockResolvedValue({ id: 1n, verseEnd: 10n }),
    },
    verseExegesis: { upsert: jest.fn().mockResolvedValue({}) },
    verseWordStudyEntry: table(), versePracticalApplication: table(), verseCrossReference: table(), verseTheme: table(),
  };
  prisma.$transaction.mockImplementation(fn => fn(tx));
  const result = await addVerseExplanation({ ...verse, crossReferences: [{ bookName: 'Romans', chapter: 5, verseNumber: 1, verseEnd: 3, referenceText: 'Quote' }] }, 'admin-1');
  expect(result.status).toBe(200);
  const { create, update } = tx.verseExplanation.upsert.mock.calls[0][0];
  expect(create).toMatchObject({ verseEnd: 10n, createdBy: 'admin-1', createdOn: expect.any(Date) });
  expect(create.updatedOn).toEqual(create.createdOn);
  expect(update).toMatchObject({ updatedBy: 'admin-1', updatedOn: expect.any(Date) });
  expect(update).not.toHaveProperty('createdOn');
  expect(tx.verseCrossReference.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ verseNumber: 1n, verseEnd: 3n })] });
});

test('explanation saves pass the expected shared version into the transaction', async () => {
  const table = () => ({ deleteMany: jest.fn().mockResolvedValue({}), createMany: jest.fn().mockResolvedValue({}) });
  const tx = {
    verseExplanation: {
      upsert: jest.fn().mockResolvedValue({ id: 1n, sharedStudyId: 7n }),
      update: jest.fn().mockResolvedValue({ id: 1n, sharedStudyId: 7n }),
      findUnique: jest.fn().mockResolvedValue({ id: 1n, sharedStudyId: 7n }),
    },
    verseExegesis: { upsert: jest.fn().mockResolvedValue({}) },
    verseWordStudyEntry: table(), versePracticalApplication: table(), verseCrossReference: table(), verseTheme: table(),
  };
  prisma.$transaction.mockImplementation(fn => fn(tx));
  await addVerseExplanation({ ...verse, id: 1, sharedStudyVersion: 5 }, 'admin-1');
  expect(tx.verseExplanation.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 1n },
    data: expect.objectContaining({ updatedBy: 'admin-1', updatedOn: expect.any(Date) }),
  }));
  expect(tx.verseExplanation.update.mock.calls[0][0].data).not.toHaveProperty('createdOn');
  const { writeStudy } = require('../shared-study/repository.js');
  expect(writeStudy).toHaveBeenCalledWith(tx, 'explanation', expect.objectContaining({ id: 1n }), {
    allowSharedEdit: true,
    expectedVersion: 5,
    returnStudySnapshot: true,
  });
});

test('saves and reopens Strong’s IDs when the dictionary has no matching entries', async () => {
  const { writeStudy } = require('../shared-study/repository.js');
  const { sharedStudyReaders } = require('../shared-study/client.js');
  writeStudy.mockImplementationOnce(jest.requireActual('../shared-study/repository.js').writeStudy);
  sharedStudyReaders.mockImplementationOnce(() => jest.requireActual('../shared-study/client.js').sharedStudyReaders(tx));
  const rows = () => ({ deleteMany: jest.fn(), createMany: jest.fn() });
  const tx = {
    bibleBook: { upsert: jest.fn() },
    bibleEdition: { upsert: jest.fn() },
    scripturePassage: { upsert: jest.fn().mockResolvedValue({ id: 10n }) },
    strongsDictionary: { findMany: jest.fn().mockResolvedValue([{ strongsId: 'H0430' }]) },
    strongsIdentifier: { createMany: jest.fn(), findMany: jest.fn().mockResolvedValue([]), update: jest.fn() },
    studyWord: { createManyAndReturn: jest.fn(async ({ data }) =>
      data.map((row, index) => ({ id: BigInt(index + 1), sortOrder: row.sortOrder })).reverse()) },
    studyWordStrong: { createMany: jest.fn() },
    passageStudy: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({ id: 12n, version: 1 }),
      // Hydrate from the links actually written by the repository.
      findMany: jest.fn(async () => [{
        id: 12n, version: 1, explanation: verse.explanation,
        takeaways: [], practicalApplications: [], themes: [], crossReferences: [],
        words: tx.studyWord.createManyAndReturn.mock.calls[0][0].data.map((row, index) => ({
          ...row, strongLinks: tx.studyWordStrong.createMany.mock.calls[0][0].data
            .filter(link => link.studyWordId === BigInt(index + 1))
            .map(link => ({ ...link, strongs: { dictionary: null } })),
        })),
      }]),
    },
    verseExplanation: {
      upsert: jest.fn().mockResolvedValue({ id: 1n }),
      update: jest.fn(),
      findUnique: jest.fn(async () => ({
        ...verse, id: 1n, exegesis: { explanationText: verse.explanation },
        sharedStudyId: tx.verseExplanation.update.mock.calls[0]?.[0].data.sharedStudyId ?? null,
        wordStudies: tx.verseWordStudyEntry.createMany.mock.calls[0][0].data,
      })),
    },
    verseExegesis: { upsert: jest.fn() },
    verseWordStudyEntry: rows(), versePracticalApplication: rows(), verseCrossReference: rows(), verseTheme: rows(),
  };
  prisma.$transaction.mockImplementation(fn => fn(tx));
  const result = await addVerseExplanation({ ...verse, wordStudies: [
    { surfaceText: 'Word', strongsId: ' h03045a ', customDefinition: 'Editorial meaning' },
    { surfaceText: 'Phrase', strongsId: 'H589/H0430', customDefinition: 'Editorial phrase' },
    { surfaceText: 'Wind', strongsId: 'H0905', customDefinition: 'Elusive striving' },
    { surfaceText: 'God', strongsId: 'h0430', customDefinition: 'The covenant God' },
  ] }, 'admin-1');
  expect(result.status).toBe(200);
  expect(tx.verseWordStudyEntry.createMany.mock.calls[0][0].data.map(row => row.strongsId)).toEqual([null, null, null, 'H0430']);
  expect(tx.strongsIdentifier.createMany).toHaveBeenCalledTimes(1);
  expect(tx.strongsIdentifier.createMany).toHaveBeenCalledWith({ skipDuplicates: true, data: [
    { id: 'H3045A', dictionaryId: null },
    { id: 'H430', dictionaryId: 'H0430' },
    { id: 'H589', dictionaryId: null },
    { id: 'H905', dictionaryId: null },
  ] });
  expect(tx.strongsDictionary.findMany).toHaveBeenCalledWith({
    where: { strongsId: { in: expect.arrayContaining(['H3045A', 'H0430', 'H430', 'H0589', 'H589', 'H0905', 'H905']) } },
    select: { strongsId: true },
  });
  expect(tx.studyWord.createManyAndReturn).toHaveBeenCalledTimes(1);
  expect(tx.studyWordStrong.createMany).toHaveBeenCalledTimes(1);
  const expected = [
    expect.objectContaining({ strongsId: 'H3045A', strongsIds: ['H3045A'], strongs: null, customDefinition: 'Editorial meaning' }),
    expect.objectContaining({ strongsId: 'H430/H589', strongsIds: ['H430', 'H589'], strongs: null, customDefinition: 'Editorial phrase' }),
    expect.objectContaining({ strongsId: 'H905', strongsIds: ['H905'], strongs: null, customDefinition: 'Elusive striving' }),
    expect.objectContaining({ strongsId: 'H430', strongsIds: ['H430'], strongs: null, customDefinition: 'The covenant God' }),
  ];
  expect(result.data.wordStudies).toEqual(expected);
  const reopened = await getVerseExplanationForEdit({ id: 1 });
  expect(reopened.status).toBe(200);
  expect(reopened.data.wordStudies).toEqual(expected);
});

test('rejects invalid Strong’s IDs instead of silently dropping them', async () => {
  const result = await addVerseExplanation({ ...verse, wordStudies: [
    { surfaceText: 'Word', strongsId: 'CH3045', customDefinition: 'Editorial meaning' },
  ] }, 'admin-1');
  expect(result).toMatchObject({ status: 400, message: "Word study 1: invalid Strong's ID" });
  const mixed = await addVerseExplanation({ ...verse, wordStudies: [
    { surfaceText: 'Word', strongsId: 'H589/H000', customDefinition: 'Editorial meaning' },
  ] }, 'admin-1');
  expect(mixed).toMatchObject({ status: 400, message: "Word study 1: invalid Strong's ID" });
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

test('daily verse saves invalidate every dependent view and the landing cache', async () => {
  await addDailyVerse({ ...verse, id: 9, sharedStudyVersion: 2 }, 'admin-1');
  const bibleKeys = cache.del.mock.calls
    .filter(([namespace]) => namespace === 'bible')
    .map(([, key]) => key);
  expect(bibleKeys).toEqual(expect.arrayContaining([
    'todays-verse:v2',
    'todays-verse:v2:en',
    'verse-by-date:v2:2026-11-18',
  ]));
  expect(cache.del).toHaveBeenCalledWith('landing', expect.stringContaining('daily-verse:'));
});

test('moving an explanation invalidates the list and the explanation and resource caches for both verses', async () => {
  const table = () => ({ deleteMany: jest.fn().mockResolvedValue({}), createMany: jest.fn().mockResolvedValue({}) });
  const wordStudies = [{ strongsId: 'H3045', surfaceText: 'Know', customDefinition: 'Know intimately', sortOrder: 0 }];
  const crossReferences = [{ bookName: 'Romans', chapter: 5, verseNumber: 1, referenceText: 'Quote', commentary: 'Comment', sortOrder: 0 }];
  const tx = {
    verseExplanation: {
      upsert: jest.fn().mockResolvedValue({ id: 1n, sharedStudyId: 7n }),
      update: jest.fn().mockImplementation(async ({ data }) => ({
        ...data, id: 1n, sharedStudyId: 7n,
        exegesis: { explanationText: verse.explanation, applicationText: '' },
        wordStudies, practicalApps: [], themes: [],
        crossReferences: crossReferences.map(row => ({ ...row, chapter: 5n, verseNumber: 1n, verseEnd: null })),
      })),
      findUnique: jest.fn().mockResolvedValue({ bookName: 'John', chapter: 3n, verseNumber: 17n }),
    },
    strongsDictionary: { findMany: jest.fn() },
    verseExegesis: { upsert: jest.fn().mockResolvedValue({}) },
    verseWordStudyEntry: table(), versePracticalApplication: table(), verseCrossReference: table(), verseTheme: table(),
  };
  prisma.$transaction.mockImplementation(fn => fn(tx));
  const result = await addVerseExplanation({
    ...verse, id: 1, sharedStudyVersion: 5, bookName: 'John', verseNumber: 18, verseEnd: null, wordStudies, crossReferences,
  }, 'admin-1');
  expect(result.status).toBe(200);
  expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 30000 });
  expect(tx.verseExplanation.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 1n }, data: expect.objectContaining({ verseNumber: 18n }),
  }));
  expect(tx.verseExplanation.upsert).not.toHaveBeenCalled();
  expect(tx.verseExplanation.findUnique).toHaveBeenCalledTimes(1);
  expect(tx.verseExegesis.upsert).not.toHaveBeenCalled();
  expect(tx.strongsDictionary.findMany).not.toHaveBeenCalled();
  expect(tx.verseWordStudyEntry.deleteMany).not.toHaveBeenCalled();
  expect(tx.verseCrossReference.deleteMany).not.toHaveBeenCalled();
  expect(tx.verseCrossReference.createMany).not.toHaveBeenCalled();
  const { writeStudy } = require('../shared-study/repository.js');
  expect(writeStudy).toHaveBeenCalledWith(tx, 'explanation', expect.objectContaining({
    id: 1n, verseNumber: 18n, exegesis: expect.objectContaining({ explanationText: verse.explanation }),
  }), expect.any(Object));
  for (const reference of ['John:3:17', 'John:3:18']) {
    expect(cache.del).toHaveBeenCalledWith('bible', `explanation-detailed:v4:${reference}`);
    expect(cache.del).toHaveBeenCalledWith('verse-resources', reference);
    expect(cache.del).toHaveBeenCalledWith('verse-resources-counts', reference);
  }
  expect(cache.set).toHaveBeenCalledWith('verse-explanation-lists', 'revision', expect.any(String), expect.any(Number));
});

test('an expired explanation save returns a retryable error without invalidating caches', async () => {
  const log = jest.spyOn(console, 'error').mockImplementation(() => {});
  try {
    prisma.$transaction.mockRejectedValueOnce(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }));
    const result = await addVerseExplanation({ ...verse, id: 1 }, 'admin-1');
    expect(result).toMatchObject({ status: 503, message: expect.stringContaining('try saving again') });
    expect(cache.del).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

test('reference-only save keeps the explanation ID and skips updates to its editorial rows', async () => {
  const root = { id: 71n, bookName: 'John', chapter: 3n, verseNumber: 18n, bibleVersion: 'BSB',
    exegesis: { explanationText: 'Original text' }, crossReferences: [{ id: 99n, commentary: 'Original note' }] };
  const tx = { verseExplanation: {
    findUnique: jest.fn().mockResolvedValue({ ...root, verseNumber: 17n, sortOrder: 42 }),
    update: jest.fn().mockResolvedValue(root),
  } };
  prisma.$transaction.mockImplementation(fn => fn(tx));
  const result = await addVerseExplanation({
    id: 71, bookName: 'John', chapter: 3, verseNumber: 18, referenceOnly: true,
  }, 'admin-1');
  expect(result).toMatchObject({ status: 200, data: { id: 71, verseNumber: 18, exegesis: { explanationText: 'Original text' } } });
  expect(tx.verseExplanation.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 71n }, data: expect.objectContaining({ verseNumber: 18n }),
  }));
  expect(tx.verseExplanation.findUnique).toHaveBeenCalledTimes(1);
  expect(require('../shared-study/repository.js').writeStudy).toHaveBeenCalledWith(tx, 'explanation', root,
    expect.objectContaining({ referenceOnly: true }));
});

test('editing one existing cross-reference patches only that row and changed field', async () => {
  const reference = { bookName: 'Romans', chapter: 5, verseNumber: 1, referenceText: 'Quote', commentary: 'Before', sortOrder: 0 };
  const savedReference = { ...reference, id: 8n, chapter: 5n, verseNumber: 1n, verseEnd: null };
  const root = { id: 1n, bookName: 'Genesis', chapter: 3n, verseNumber: 6n,
    wordStudies: [], practicalApps: [], themes: [], crossReferences: [savedReference] };
  const tx = {
    verseExplanation: { findUnique: jest.fn().mockResolvedValue(root), update: jest.fn().mockResolvedValue(root) },
    verseCrossReference: { update: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
  };
  prisma.$transaction.mockImplementation(fn => fn(tx));
  const result = await addVerseExplanation({
    id: 1, bookName: 'Genesis', chapter: 3, verseNumber: 6,
    crossReferences: [{ ...reference, commentary: 'After' }],
  }, 'admin-1');
  expect(result.status).toBe(200);
  expect(tx.verseCrossReference.update).toHaveBeenCalledTimes(1);
  expect(tx.verseCrossReference.update).toHaveBeenCalledWith({ where: { id: 8n }, data: { commentary: 'After' } });
  expect(tx.verseCrossReference.deleteMany).not.toHaveBeenCalled();
  expect(tx.verseCrossReference.createMany).not.toHaveBeenCalled();
});

test.each([{}, { id: 1 }])('rejects a reference collision without overwriting the other record (%j)', async edit => {
  const duplicate = Object.assign(new Error('Unique constraint'), { code: 'P2002' });
  const tx = {
    verseExplanation: {
      create: jest.fn().mockRejectedValue(duplicate),
      update: jest.fn().mockRejectedValue(duplicate),
      findUnique: jest.fn().mockResolvedValue(null),
      upsert: jest.fn(),
    },
    verseExegesis: { upsert: jest.fn() },
  };
  prisma.$transaction.mockImplementation(fn => fn(tx));
  const result = await addVerseExplanation({ ...verse, ...edit, createOnly: !edit.id }, 'admin-1');
  expect(result).toMatchObject({ status: 409, message: expect.stringContaining('already has an explanation') });
  expect(tx.verseExplanation.upsert).not.toHaveBeenCalled();
  expect(tx.verseExegesis.upsert).not.toHaveBeenCalled();
});

test('incomplete cross references return a clear validation error', async () => {
  const result = await addVerseExplanation({ ...verse, crossReferences: [{ bookName: '', chapter: 0, verseNumber: 0 }] }, 'admin-1');
  expect(result.status).toBe(400);
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

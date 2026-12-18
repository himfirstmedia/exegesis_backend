jest.mock('../../config/db.js', () => ({ prisma: {
  $queryRaw: jest.fn(),
  strongsDictionary: { findMany: jest.fn(), count: jest.fn() },
  verseWord: { findMany: jest.fn() },
  studyWord: { findMany: jest.fn() },
  verseWordStudy: { findMany: jest.fn() },
  verseWordStudyEntry: { findMany: jest.fn() },
  verseResource: { findMany: jest.fn() },
} }));
jest.mock('../../services/cacheService.js', () => ({ cache: {} }));
jest.mock('./translation.js', () => ({ translateStrongsData: jest.fn(), translateBibleTopics: jest.fn() }));
jest.mock('./searchTranslation.js', () => ({ translateSearchPage: jest.fn() }));
import { prisma } from '../../config/db.js';
import { translateSearchPage } from './searchTranslation.js';
import { searchStrongs, getBookWords, getRandomWords } from './service.js';

beforeEach(() => {
  jest.resetAllMocks();
  prisma.$queryRaw.mockResolvedValue([]);
  prisma.studyWord.findMany.mockResolvedValue([]);
  prisma.verseWordStudy.findMany.mockResolvedValue([]);
  prisma.verseWordStudyEntry.findMany.mockResolvedValue([]);
  prisma.verseResource.findMany.mockResolvedValue([]);
  translateSearchPage.mockImplementation(async entries => entries);
});

it('caps search pages at two and preserves offset, total and the canonical language filter', async () => {
  prisma.strongsDictionary.findMany.mockResolvedValueOnce(
    Array.from({ length: 8 }, (_, i) => ({ strongsId: `H${i + 1}` })),
  ).mockResolvedValueOnce([
    { strongsId: 'H3', verseExplanationWordStudies: [], _count: { verseExplanationWordStudies: 0 } },
    { strongsId: 'H4', verseExplanationWordStudies: [], _count: { verseExplanationWordStudies: 0 } },
  ]);
  translateSearchPage.mockImplementation(async entries => entries.map(entry => ({ ...entry, contentLanguage: 'hi' })));
  const result = await searchStrongs('thanks', 50, 2, 'hi', 'Hebrew');
  expect(prisma.strongsDictionary.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ strongsId: { startsWith: 'H', mode: 'insensitive' } }),
  }));
  expect(result.data.data.map(row => row.strongsId)).toEqual(['H3', 'H4']);
  expect(result.data).toMatchObject({ total: 8, hasNext: true, contentLanguage: 'hi' });
  expect(translateSearchPage).toHaveBeenCalledWith(expect.arrayContaining([
    expect.not.objectContaining({ verseExplanationWordStudies: expect.anything() }),
  ]), 'hi');
});

it('ranks study-only Jesus before incidental mentions and merges padded dictionary IDs before paging', async () => {
  prisma.strongsDictionary.findMany.mockResolvedValueOnce([
    { strongsId: 'G0001', shortDefinition: 'Alpha' },
    { strongsId: 'G0025', shortDefinition: 'Love' },
  ]).mockResolvedValueOnce([]);
  prisma.$queryRaw.mockResolvedValueOnce([
    { id: 'G25', wordId: 3n, heading: 'Love of Jesus — Agapao' },
    { id: 'G2424', wordId: 4n, heading: 'Jesus — Iēsous' },
  ]).mockResolvedValueOnce([{
    key: 'G2424', total: 53, surfaceText: 'Jesus — Iēsous', customDefinition: 'The name of Jesus.',
    bookName: 'Matthew', chapter: 1, verseNumber: 21,
  }]);
  const { data } = await searchStrongs('  jEsUs ', 1, 0, 'en', 'Greek');
  expect(data).toMatchObject({ total: 3, hasNext: true, data: [{
    strongsId: 'G2424', hasDictionaryEntry: false, contextualStudyCount: 53,
    contextualStudies: [{ surfaceText: 'Jesus — Iēsous', reference: { bookName: 'Matthew' } }],
  }] });
});

it('caps Browse at four fully translated rows and advances using the requested offset', async () => {
  const ids = ['H5', 'H6', 'H7', 'H8'];
  prisma.strongsDictionary.count.mockResolvedValue(12);
  prisma.strongsDictionary.findMany.mockResolvedValue(ids.map(strongsId => ({ strongsId, verseExplanationWordStudies: [] })));
  translateSearchPage.mockImplementation(async entries => entries.map(entry => ({ ...entry, contentLanguage: 'hi' })));
  const result = await getBookWords('Psalms', 100, 4, 'hi');
  expect(prisma.strongsDictionary.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 4, skip: 4 }));
  expect(result.data).toMatchObject({ total: 12, hasNext: true, contentLanguage: 'hi' });
  expect(result.data.data).toHaveLength(4);
  expect(translateSearchPage).toHaveBeenCalledWith(expect.any(Array), 'hi');
});

it('searches inside the selected verse and uses the imported surface word if there is no study note', async () => {
  prisma.strongsDictionary.count.mockResolvedValue(5);
  prisma.strongsDictionary.findMany.mockResolvedValue([{
    strongsId: 'H7225', shortDefinition: 'Beginning', fullDefinition: 'The start of a period',
    verseWords: [{ bookName: 'Genesis', chapter: 1n, verse: 1n, surfaceText: 'In the beginning', translation: 'BSB' }],
  }]);

  const { data } = await getBookWords('Genesis', 1, 1, 'en', 'all', 'study', { chapter: 1, verse: 1, q: 'beginning' });

  expect(prisma.strongsDictionary.findMany).toHaveBeenCalledWith(expect.objectContaining({
    skip: 1, take: 1,
    where: expect.objectContaining({
      OR: expect.arrayContaining([{ verseWords: { some: { bookName: 'Genesis', chapter: 1n, verse: 1n } } }]),
      AND: [expect.objectContaining({ OR: expect.arrayContaining([{ verseWords: { some: expect.objectContaining({ chapter: 1n, verse: 1n }) } }]) })],
    }),
  }));
  expect(data.nextOffset).toBe(2);
  expect(data.data[0]).toMatchObject({
    fullDefinition: 'The start of a period',
    contextualStudies: [{ surfaceText: 'In the beginning', reference: { bookName: 'Genesis', chapter: 1, verseNumber: 1 } }],
  });
});

it('keeps Browse totals and the language marker on an empty last page', async () => {
  prisma.strongsDictionary.findMany.mockResolvedValue([]);
  prisma.strongsDictionary.count.mockResolvedValue(1);
  const result = await getBookWords('Psalms', 4, 4, 'hi');
  expect(result.data).toEqual({ data: [], total: 1, hasNext: false, contentLanguage: 'hi' });
});

it('returns a shuffled random window without requiring a book filter', async () => {
  const ids = Array.from({ length: 12 }, (_, index) => `H${index + 1}`);
  prisma.strongsDictionary.count.mockResolvedValue(100);
  prisma.strongsDictionary.findMany.mockResolvedValue(ids.map(strongsId => ({ strongsId })));
  translateSearchPage.mockImplementation(async entries => entries.map(entry => ({ ...entry, contentLanguage: 'fr' })));
  const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
  const result = await getRandomWords(6, 'fr', 'Hebrew', 'preview');
  expect(prisma.strongsDictionary.findMany).toHaveBeenCalledWith(expect.objectContaining({
    skip: 32,
    take: 36,
    where: { strongsId: { startsWith: 'H', mode: 'insensitive' } },
  }));
  expect(result.data).toMatchObject({ total: 100, hasNext: true, contentLanguage: 'fr', nextOffset: null });
  expect(result.data.data).toHaveLength(6);
  expect(prisma.studyWord.findMany).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({
      strongLinks: { some: { strongsId: { in: expect.arrayContaining(['H0001']) } } },
    }),
  }));
  expect(translateSearchPage).toHaveBeenCalledWith(expect.any(Array), 'fr');
  random.mockRestore();
});

it('keeps the web-authored word studies on the random Browse page', async () => {
  prisma.strongsDictionary.count.mockResolvedValue(1);
  prisma.strongsDictionary.findMany.mockResolvedValue([{ strongsId: 'H0935' }]);
  prisma.studyWord.findMany.mockResolvedValue([{
    surfaceText: 'Returned / Came',
    contextualMeaning: 'Coming or returning into a place',
    sortOrder: 0,
    strongLinks: [{ strongsId: 'H0935' }],
    study: {
      bibleEditionId: 'BSB',
      passage: { startChapter: 6, startVerse: 4, endChapter: 6, endVerse: 4, book: { name: 'Genesis' } },
      themes: [{ text: 'Return' }],
    },
  }]);
  translateSearchPage.mockImplementation(async entries => entries.map(entry => ({ ...entry, contentLanguage: 'en' })));
  const result = await getRandomWords(6, 'en', 'all', 'preview');
  expect(result.data.data[0]).toMatchObject({
    strongsId: 'H0935',
    hasDictionaryEntry: true,
    contextualStudyCount: 1,
    contextualStudies: [expect.objectContaining({
      surfaceText: 'Returned / Came',
      customDefinition: 'Coming or returning into a place',
    })],
  });
});

it('skips dictionary rows whose ids are outside the canonical Strong ranges', async () => {
  prisma.strongsDictionary.count.mockResolvedValue(4);
  prisma.strongsDictionary.findMany.mockResolvedValue([
    { strongsId: 'G24423A' },
    { strongsId: 'H0905A' },
    { strongsId: 'H0000A' },
    { strongsId: 'junk' },
  ]);
  translateSearchPage.mockImplementation(async entries => entries.map(entry => ({ ...entry, contentLanguage: 'en' })));
  const result = await getRandomWords(6, 'en', 'all', 'preview');
  expect(result.data.data.map(entry => entry.strongsId)).toEqual(['H0905A']);
});

it('returns an empty random page without querying rows when the dictionary is empty', async () => {
  prisma.strongsDictionary.count.mockResolvedValue(0);
  const result = await getRandomWords(6, 'hi', 'all', 'preview');
  expect(prisma.strongsDictionary.findMany).not.toHaveBeenCalled();
  expect(result.data).toEqual({ data: [], total: 0, hasNext: false, contentLanguage: 'hi', nextOffset: null });
});

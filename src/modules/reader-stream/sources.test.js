jest.mock('../bible/service.js', () => ({ getTodaysVerse: jest.fn(), getTodaysDevotion: jest.fn(),
  getTodaysExegesis: jest.fn(), getVerseExplanation: jest.fn(), getAllDailyExegesisPublic: jest.fn() }));
jest.mock('../book-prologues/service.js', () => ({ getBookPrologue: jest.fn(), getAllBookPrologues: jest.fn() }));
jest.mock('../verse-resources/service.js', () => ({ getVerseResources: jest.fn() }));
jest.mock('../strongs/service.js', () => ({ getStrongsEntry: jest.fn() }));
jest.mock('../bible-translations/service.js', () => ({ getBookHeadings: jest.fn() }));
jest.mock('../../config/db.js', () => ({ prisma: { dailyExegesis: { findFirst: jest.fn() } } }));
import * as bible from '../bible/service.js';
import * as books from '../book-prologues/service.js';
import * as resources from '../verse-resources/service.js';
import * as strongs from '../strongs/service.js';
import * as translations from '../bible-translations/service.js';
import { prisma } from '../../config/db.js';
import { loadReaderSource, loadBookIndex, loadExegesisIndex, splitSurfaceText } from './sources.js';
import { buildReaderPlan } from './plan.js';

beforeEach(() => jest.resetAllMocks());
it.each([
  ['daily-verse', 'getTodaysVerse'], ['daily-devotion', 'getTodaysDevotion'], ['daily-exegesis', 'getTodaysExegesis'],
  ['verse-explanation', 'getVerseExplanation'],
])('loads %s source internally in English, never a pretranslated article', async (kind, method) => {
  bible[method].mockResolvedValue({ status: 200, data: { id: '1', title: 'Source title' } });
  await loadReaderSource({ kind, params: { bookName: 'Genesis', chapter: 1, verseNumber: 1 } });
  expect(bible[method]).toHaveBeenCalledWith(expect.objectContaining({ lang: 'en' }));
});
it('keeps exegesis ID lookup restricted to published records', async () => {
  prisma.dailyExegesis.findFirst.mockResolvedValue({ id: 7n, title: 'Published title' });
  const result = await loadReaderSource({ kind: 'daily-exegesis', params: { id: '7' } });
  expect(prisma.dailyExegesis.findFirst).toHaveBeenCalledWith({ where: { id: 7n, isPublished: true } });
  expect(result.source.id).toBe(7);
});
it('uses a numeric book ordinal so providers cannot misread hyphenated ordinals', async () => {
  books.getBookPrologue.mockResolvedValue({ status: 200, data: { bookName: 'Isaiah' } });
  const result = await loadReaderSource({ kind: 'book-overview', params: { bookName: 'Isaiah' } });
  expect(result.source.designation).toBe('The 23rd Book of the Bible');
  expect(result.fields).toContain('title');
  expect(result.atomicFields).toContain('title');
});

it('keeps the full unscoped study stream compatible with other consumers', async () => {
  bible.getVerseExplanation.mockResolvedValue({ status: 200, data: {
    id: '1', exegesis: { explanationText: 'Explanation' }, studyMetadata: { introduction: 'Intro' },
    wordStudies: [{ surfaceText: 'λόγος', strongs: { shortDefinition: 'word' } }],
    practicalApps: [{ applicationText: 'Apply' }], crossReferences: [{ commentary: 'Commentary' }],
    themes: [{ themeName: 'Grace' }], explanation: 'Legacy duplicate',
  } });
  const result = await loadReaderSource({ kind: 'verse-explanation', params: { bookName: 'John', chapter: 1, verseNumber: 1 } });
  expect(bible.getVerseExplanation).toHaveBeenCalledWith(expect.objectContaining({ lang: 'en' }));
  expect(result.fields).toEqual(['exegesis', 'studyMetadata', 'wordStudies', 'practicalApps', 'crossReferences', 'themes']);
});

describe('mobile verse actions', () => {
  const params = { bookName: 'Genesis', chapter: 1, verseNumber: 25, bibleVersion: 'NKJV' };
  const request = verseAction => ({ kind: 'verse-explanation', verseAction, params });
  beforeEach(() => {
    bible.getVerseExplanation.mockResolvedValue({ status: 200, data: {
      id: 12, ...params, sourceBibleVersion: 'Berean', verseText: 'Selected scripture',
      exegesis: { explanationText: 'Explanation', applicationText: '', id: 13 },
      explanation: 'Duplicate', application: 'Legacy application',
      studyMetadata: { introduction: 'Intro', backgroundAuthor: 'Moses', backgroundContext: 'Book context',
        backgroundBook: 'Unused book field', finalThoughts: 'Conclusion' },
      practicalApps: [{ applicationText: 'Other application' }], themes: [{ themeName: 'Theme' }],
      crossReferences: [{ commentary: 'Commentary' }],
      wordStudies: [{
        id: 14, sortOrder: 2, alignment: 'related', strongsId: 'H2416/H776', strongsIds: ['H2416', 'H776'],
        surfaceText: 'Beast — חַי', linkedHeadwords: ['חַי (chay)', 'אֶרֶץ (eretz)'],
        strongs: { strongsId: 'H2416', originalWord: 'חַי', transliteration: 'chay', language: 'hebrew',
          shortDefinition: 'Living animal', fullDefinition: 'Unused full definition', adminExplanation: 'Admin note',
          verseReferences: [{ bookName: 'Genesis', chapter: 1, verse: 24, verseText: 'Selected citation', verseWords: ['Hidden'] }],
          crossReferenceDetails: [{ reference: 'Genesis 1:29', verseText: 'Selected cross-reference', translation: 'NKJV' }],
          crossReferences: 'Genesis 1:24, Genesis 1:29.' },
      }, { surfaceText: 'Earth', customDefinition: 'The dry land.', strongs: { strongsId: 'H776', shortDefinition: 'Earth' } }],
    } });
  });

  it('returns only the Explain prose and folds legacy application into the visible field', async () => {
    const { source, fields } = await loadReaderSource(request('explain'));
    expect(bible.getVerseExplanation).toHaveBeenCalledWith({ ...params, lang: 'en' });
    expect(fields).toEqual(['exegesis', 'studyMetadata']);
    expect(source).toEqual({ bibleVersion: 'NKJV', exegesis: { explanationText: 'Explanation',
      applicationText: 'Legacy application' }, studyMetadata: { introduction: 'Intro' } });
  });

  it.each([
    [{ learnMore: 'Legacy advice' }, 'Legacy advice'],
    [{ learnMore: 'A conclusion', finalThoughts: 'A conclusion' }, undefined],
    [{ learnMore: 'First point Second point', takeaways: ['First point', 'Second point'] }, undefined],
    [{ learnMore: 'Intro', studyMetadata: { introduction: 'Intro' } }, undefined],
  ])('keeps genuine legacy application without repeating introduction or conclusion (%j)', async (legacy, applicationText) => {
    bible.getVerseExplanation.mockResolvedValue({ status: 200, data: { explanation: 'Legacy explanation', ...legacy } });
    const { source } = await loadReaderSource(request('explain'));
    expect(source.exegesis).toEqual({ explanationText: 'Legacy explanation', ...(applicationText && { applicationText }) });
  });

  it('returns just the edition-specific Author and Book prose for Background', async () => {
    const { source, fields } = await loadReaderSource(request('background'));
    expect(fields).toEqual(['studyMetadata']);
    expect(source).toEqual({ bibleVersion: 'NKJV', studyMetadata: { backgroundAuthor: 'Moses', backgroundContext: 'Book context' } });
  });

  it('keeps headings, visible meanings and citations, and only translates gloss and definition prose', async () => {
    const { source, fields } = await loadReaderSource(request('strongs'));
    expect(fields).toEqual(['wordStudies']);
    expect(source).toEqual({ bibleVersion: 'NKJV', wordStudies: [{
      sortOrder: 2, alignment: 'related', strongsId: 'H2416/H776', linkedHeadwords: ['חַי (chay)', 'אֶרֶץ (eretz)'],
      surfaceText: 'Beast — חַי', surfaceTextGloss: 'Beast', surfaceTextOriginal: 'חַי',
      strongs: { strongsId: 'H2416', originalWord: 'חַי', transliteration: 'chay', language: 'hebrew',
        shortDefinition: 'Living animal', crossReferences: 'Genesis 1:24, Genesis 1:29.',
        verseReferences: [{ bookName: 'Genesis', chapter: 1, verse: 24, verseText: 'Selected citation' }],
        crossReferenceDetails: [{ reference: 'Genesis 1:29', verseText: 'Selected cross-reference' }] },
    }, { surfaceText: 'Earth', surfaceTextGloss: 'Earth', surfaceTextOriginal: '', customDefinition: 'The dry land.',
      strongs: { strongsId: 'H776' } }] });
    const plan = buildReaderPlan(source, fields, [], { verseAction: 'strongs' });
    expect(plan.jobs.map(job => job.text)).toEqual(['Beast', 'Living animal', 'Earth', 'The dry land.']);
    const translated = ['Bête', 'Animal vivant', 'Terre', 'Le sol sec.'];
    expect(plan.render(translated).wordStudies[0].strongs.verseReferences).toEqual(source.wordStudies[0].strongs.verseReferences);
  });

  it.each([404, 503])('preserves lookup error %d', async status => {
    bible.getVerseExplanation.mockResolvedValue({ status });
    await expect(loadReaderSource(request('background'))).rejects.toMatchObject({ status });
  });
});

it('splits an admin word gloss from its canonical original-language text', () => {
  expect(splitSurfaceText('Give Thanks — יָדָה (yadah)')).toEqual({
    gloss: 'Give Thanks', original: 'יָדָה (yadah)',
  });
  expect(splitSurfaceText('Returned / Came בּוֹא – bo')).toEqual({
    gloss: 'Returned / Came', original: 'בּוֹא bo',
  });
  expect(splitSurfaceText('Commanded צָוָה — tsavah')).toEqual({
    gloss: 'Commanded', original: 'צָוָה tsavah',
  });
  expect(splitSurfaceText('LORD')).toEqual({ gloss: 'LORD', original: '' });
  expect(splitSurfaceText('λόγος')).toEqual({ gloss: '', original: 'λόγος' });
  expect(splitSurfaceText('Created  בָּרָא bara')).toEqual({
    gloss: 'Created', original: 'בָּרָא bara',
  });
  expect(splitSurfaceText('Earth  אֶרֶץ eretz')).toEqual({
    gloss: 'Earth', original: 'אֶרֶץ eretz',
  });
  expect(splitSurfaceText('Saw  ra’ah ')).toEqual({
    gloss: 'Saw', original: 'ra’ah',
  });
  expect(splitSurfaceText('Darkness  choshek')).toEqual({
    gloss: 'Darkness', original: 'choshek',
  });
});

it('streams an English gloss beside the canonical word-study text', async () => {
  bible.getVerseExplanation.mockResolvedValue({ status: 200, data: {
    id: '137', exegesis: { explanationText: 'Explanation' },
    wordStudies: [{
      surfaceText: 'Give Thanks — יָדָה (yadah)',
      strongs: { shortDefinition: 'to give thanks',
        verseReferences: [{ surfaceText: 'LORD', bookName: 'Psalms' }] },
    }],
  } });
  const result = await loadReaderSource({
    kind: 'verse-explanation',
    params: { bookName: 'Psalms', chapter: 1, verseNumber: 3 },
  });
  expect(result.source.wordStudies[0]).toMatchObject({
    surfaceText: 'Give Thanks — יָדָה (yadah)',
    surfaceTextGloss: 'Give Thanks',
    surfaceTextOriginal: 'יָדָה (yadah)',
    strongs: { verseReferences: [{ surfaceText: 'LORD', surfaceTextGloss: 'LORD', surfaceTextOriginal: '', bookName: 'Psalms' }] },
  });
});

it('streams the daily word-study heading gloss while keeping its transliteration', async () => {
  bible.getTodaysVerse.mockResolvedValue({ status: 200, data: {
    id: '12',
    wordStudies: [{ word: 'Saw  ra’ah ', strongs: 'H7200', definition: 'Means to see.' }],
  } });
  const result = await loadReaderSource({ kind: 'daily-verse', params: {} });
  expect(result.source.wordStudies[0]).toMatchObject({
    word: 'Saw  ra’ah ',
    surfaceTextGloss: 'Saw',
    surfaceTextOriginal: 'ra’ah',
  });
});

it('extracts glosses from legacy daily JSON and preserves suffixes and IDs', async () => {
  const wordStudies = JSON.stringify([
    { word: 'Ram -ayil', strongsId: 'H352', definition: 'A male sheep.' },
    { word: 'Slaughtered - Slaughtered', strongsId: 'H7819' },
    { word: 'Ox-baqar', strongsId: 'H1241' },
  ]);
  bible.getTodaysVerse.mockResolvedValue({ status: 200, data: { wordStudies } });
  const { source } = await loadReaderSource({ kind: 'daily-verse' });
  expect(JSON.parse(source.wordStudies)).toEqual([
    { ...JSON.parse(wordStudies)[0], surfaceTextGloss: 'Ram', surfaceTextOriginal: 'ayil' },
    { ...JSON.parse(wordStudies)[1], surfaceTextGloss: 'Slaughtered', surfaceTextOriginal: 'Slaughtered' },
    { ...JSON.parse(wordStudies)[2], surfaceTextGloss: 'Ox', surfaceTextOriginal: 'baqar' },
  ]);
});

it('loads a Strongs entry by canonical id in English and streams grammar fields', async () => {
  strongs.getStrongsEntry.mockResolvedValue({ status: 200, data: {
    id: 9n, strongsId: 'H3068', shortDefinition: 'LORD', partOfSpeech: 'noun',
    gender: 'masculine', number: 'singular',
    contextualStudies: [{ customDefinition: 'A study' }],
    verseReferences: [{ bookName: 'Psalms', chapter: 1, verse: 3, surfaceText: 'LORD' }],
  } });
  const result = await loadReaderSource({ kind: 'strongs-entry', params: { strongsId: 'h3068' } });
  expect(strongs.getStrongsEntry).toHaveBeenCalledWith('H3068', 'en');
  expect(result.source.id).toBe(9);
  expect(result.fields).toContain('shortDefinition');
  expect(result.fields).toContain('contextualStudies');
  expect(result.fields).toEqual(expect.arrayContaining([
    'partOfSpeech', 'grammaticalCase', 'gender', 'number',
  ]));
  expect(result.source.verseReferences[0]).toMatchObject({
    surfaceText: 'LORD', surfaceTextGloss: 'LORD', surfaceTextOriginal: '',
  });
});

it('loads chapter headings as reader content', async () => {
  translations.getBookHeadings.mockResolvedValue({ status: 200, data: {
    bookName: 'Psalms', chapters: { 1: [{ verse: 1, heading: 'The Two Paths' }] },
  } });
  const result = await loadReaderSource({
    kind: 'book-headings', params: { bookName: 'Psalms' },
  });
  expect(translations.getBookHeadings).toHaveBeenCalledWith({ bookName: 'Psalms' });
  expect(result.source).toEqual({
    bookName: 'Psalms', chapters: { 1: [{ verse: 1, heading: 'The Two Paths' }] },
  });
  expect(result.fields).toEqual(['chapters']);
  expect(result.atomicFields).toEqual(['heading']);
});

it('selects only the requested resource scope and returns availability without English content', async () => {
  resources.getVerseResources.mockResolvedValue({ status: 200, data: { commentaries: [{ text: 'Commentary' }], dictionaryTerms: [{ definition: 'Definition' }] } });
  const result = await loadReaderSource({ kind: 'verse-resources', scope: 'dictionary', params: { bookName: 'Genesis', chapter: 1, verseNumber: 1 } });
  expect(result.fields).toEqual(['dictionaryTerms', 'studyTools']);
  expect(result.availableScopes).toEqual(['commentaries', 'dictionary']);
});
it('returns metadata-only library and series indexes', async () => {
  books.getAllBookPrologues.mockResolvedValue({ status: 200, data: { data: [{ id: '1', bookName: 'Genesis', summary: 'English summary' }], total: 1 } });
  bible.getAllDailyExegesisPublic.mockResolvedValue({ status: 200, data: { content: [{ id: '1', passageReference: 'Genesis 1:1', teachingBody: 'English teaching' }], totalElements: 1 } });
  expect((await loadBookIndex({ lang: 'fr' })).data.data).toEqual([{ id: '1', bookName: 'Genesis' }]);
  expect((await loadBookIndex({ lang: 'en' })).data.data[0]).toMatchObject({
    id: '1', bookName: 'Genesis', keyTheme: 'English summary', contentLanguage: 'en',
  });
  expect((await loadExegesisIndex({})).data.content[0].teachingBody).toBeUndefined();
});

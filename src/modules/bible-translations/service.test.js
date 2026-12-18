import {
  normalizeTranslationId,
  getTranslationDisplayName,
  getVerse,
  getVerses,
  getVersesBatch,
  getBibleMetadata,
  searchVerses,
  getBooksWithMaxChapters,
  getChapters,
  getAllTranslations,
  getCatalog,
  hasNkjv,
  __booksIndexDirectories,
  __persistBooksIndex,
} from './service.js';
import fs from 'fs';
import path from 'path';

describe('normalizeTranslationId', () => {
  test('writes generated indexes outside the watched source tree', () => {
    expect(__booksIndexDirectories.committed).toContain(path.join('src', 'modules'));
    expect(__booksIndexDirectories.generated).not.toContain(path.join('src', 'modules'));
    expect(__booksIndexDirectories.generated).toContain(path.join('.cache', 'bible-indexes'));
  });

  test('treats generated index directory failures as non-fatal', async () => {
    const mkdir = jest.spyOn(fs.promises, 'mkdir').mockRejectedValueOnce(
      new Error('read-only filesystem'),
    );
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      __persistBooksIndex(path.join(__booksIndexDirectories.generated, 'test.json'), []),
    ).resolves.toBe(false);

    mkdir.mockRestore();
    consoleError.mockRestore();
  });

  test('resolves both NKJV spellings to the available edition', () => {
    const edition = hasNkjv() ? 'NKJV' : 'Tyndale';
    expect(normalizeTranslationId('NKJV')).toBe(edition);
    expect(normalizeTranslationId('NKJ')).toBe(edition);
  });

  test('resolves BSB to Berean', () => {
    expect(normalizeTranslationId('BSB')).toBe('Berean');
  });

  test('resolves case variants (darby → Darby)', () => {
    expect(normalizeTranslationId('darby')).toBe('Darby');
    expect(normalizeTranslationId('KJV')).toBe('KJV');
    expect(normalizeTranslationId('kjv')).toBe('KJV');
  });

  test('resolves full display names (Tyndale Bible → Tyndale)', () => {
    expect(normalizeTranslationId('Tyndale Bible')).toBe('Tyndale');
  });

  test('resolves full XML file names (EnglishKJBible → KJV)', () => {
    expect(normalizeTranslationId('EnglishKJBible')).toBe('KJV');
  });

  test('trims surrounding whitespace', () => {
    expect(normalizeTranslationId('  Tyndale  ')).toBe('Tyndale');
  });

  test('returns unknown ids untouched so callers surface Translation not found', () => {
    expect(normalizeTranslationId('WEB')).toBe('WEB');
    expect(normalizeTranslationId('WEBSTER')).toBe('WEBSTER');
  });
});

describe('catalog presentation', () => {
  test('uses recognizable names, abbreviations, and actual XML filenames', () => {
    const catalog = getCatalog();
    const kjv = catalog.find((entry) => entry.id === 'KJV');
    const berean = catalog.find((entry) => entry.id === 'Berean');
    const bengali = catalog.find((entry) => entry.id === 'Bengali');

    expect(kjv).toMatchObject({
      name: 'King James Version (KJV)',
      abbreviation: 'KJV',
      fileName: 'EnglishKJBible.xml',
    });
    expect(berean).toMatchObject({
      name: 'Berean Standard Bible (BSB)',
      abbreviation: 'BSB',
      fileName: 'EnglishBereanBible.xml',
    });
    expect(bengali).toMatchObject({
      name: 'ইন্ডিয়ান রিভাইজড ভার্সন (IRV-BEN)',
      abbreviation: 'IRV-BEN',
      fileName: 'BengaliBible.xml',
      year: '2019',
    });
  });

  test('starts the English catalog with Berean and lists NKJV when available', () => {
    const english = getCatalog().filter((entry) => entry.language === 'en');
    expect(english[0].id).toBe('Berean');
    expect(english.some((entry) => entry.id === 'NKJV')).toBe(hasNkjv());
  });

  test.each([
    ['Assamese', 'AssameseBible.xml'],
    ['Dogri', 'DogriBible.xml'],
    ['Konkani', 'KonkaniBible.xml'],
    ['Maithili', 'MaithiliBible.xml'],
    ['Meitei', 'MeiteiBible.xml'],
    ['OdiaIRV2017', 'OdiaIRV2017Bible.xml'],
    ['SanskritDevanagari', 'SanskritDevanagariBible.xml'],
    ['SantaliCommon', 'SantaliCommonBible.xml'],
    ['SindhiMuslim', 'SindhiMuslimBible.xml'],
  ])('returns the real filename for %s', (translationId, fileName) => {
    expect(getCatalog().find((entry) => entry.id === translationId)).toMatchObject({
      fileName,
    });
  });
});

describe('getTranslationDisplayName', () => {
  test('returns the proper name for aliased ids', () => {
    expect(getTranslationDisplayName('NKJV')).toBe(hasNkjv() ? 'New King James Version' : 'Tyndale Bible');
    expect(getTranslationDisplayName('BSB')).toBe('Berean Standard Bible');
    expect(getTranslationDisplayName('KJV')).toBe('King James Version');
  });

  test('falls back to the raw id for unknown translations', () => {
    expect(getTranslationDisplayName('WEBSTER')).toBe('WEBSTER');
  });
});

describe('getVerse (real XML files)', () => {
  test('fetches a verse with the NKJV id', async () => {
    const verse = await getVerse('NKJV', 'Genesis', 1, 1);
    expect(verse.bookName).toBe('Genesis');
    expect(verse.chapterNumber).toBe(1);
    expect(verse.verseNumber).toBe(1);
    expect(verse.text.length).toBeGreaterThan(0);
  });

  test('fetches a verse with the canonical Tyndale id', async () => {
    const verse = await getVerse('Tyndale', 'John', 3, 16);
    expect(verse.text.length).toBeGreaterThan(0);
  });

  test('fetches a verse with lowercase id (case-insensitive)', async () => {
    const verse = await getVerse('kjv', 'Psalms', 23, 1);
    expect(verse.text.length).toBeGreaterThan(0);
  });

  test.each([
    'Urdu',
    'GreekModern1904',
    'Tamil2017',
    'Telugu',
    'MarathiIRVMAR',
    'Gujarati2017',
    'KannadaIRV',
    'MalayalamBCS',
    'PunjabiIRV',
    'Nepali2012',
  ])('fetches Genesis 1:1 from the %s XML', async (translationId) => {
    const verse = await getVerse(translationId, 'Genesis', 1, 1);
    expect(verse).toMatchObject({
      bookName: 'Genesis',
      chapterNumber: 1,
      verseNumber: 1,
    });
    expect(verse.text.length).toBeGreaterThan(0);
  });

  test.each([
    'Assamese',
    'OdiaIRV2017',
    'SindhiMuslim',
  ])('fetches Genesis 1:1 from the new %s XML', async (translationId) => {
    const verse = await getVerse(translationId, 'Genesis', 1, 1);
    expect(verse).toMatchObject({
      bookName: 'Genesis',
      chapterNumber: 1,
      verseNumber: 1,
    });
    expect(verse.text.length).toBeGreaterThan(0);
  });

  test.each([
    'Dogri',
    'Konkani',
    'Maithili',
    'Meitei',
    'SanskritDevanagari',
    'SantaliCommon',
  ])('fetches Matthew 1:1 from the new NT-only %s XML', async (translationId) => {
    const verse = await getVerse(translationId, 'Matthew', 1, 1);
    expect(verse).toMatchObject({
      bookName: 'Matthew',
      chapterNumber: 1,
      verseNumber: 1,
    });
    expect(verse.text.length).toBeGreaterThan(0);
  });

  test('throws Translation not found for a translation with no XML file', async () => {
    await expect(getVerse('WEB', 'Genesis', 1, 1)).rejects.toThrow(
      'Translation not found',
    );
    await expect(getVerse('WEBSTER', 'Genesis', 1, 1)).rejects.toThrow(
      'Translation not found',
    );
  });
});

describe('fast XML reader paths', () => {
  test('returns a complete chapter with the existing response contract', async () => {
    const chapter = await getVerses('French', 'Genesis', 1);
    expect(chapter).toMatchObject({
      bookNumber: 1,
      bookName: 'Genesis',
      chapterNumber: 1,
    });
    expect(chapter.verses).toHaveLength(31);
    expect(chapter.verses[0].verseNumber).toBe(1);
    expect(typeof chapter.verses[0].text).toBe('string');
  });

  test('decodes XML entities when parsing a chapter fragment', async () => {
    const verse = await getVerse('French', 'Leviticus', 27, 3);
    expect(typeof verse.text).toBe('string');
    expect(verse.text).not.toContain('&amp;');
  });

  test('derives books and chapter counts without a full XML parse', async () => {
    const books = await getBooksWithMaxChapters('French');
    const genesis = books.find((book) => book.bookName === 'Genesis');
    expect(books).toHaveLength(66);
    expect(genesis).toMatchObject({
      bookNumber: 1,
      chaptersCount: 50,
      maxChapter: 50,
    });

    const chapters = await getChapters('French', 'Genesis');
    expect(chapters.chapters).toHaveLength(50);
    expect(chapters.chapters[0]).toEqual({
      chapterNumber: 1,
      versesCount: 31,
    });
  });

  test('batch reads reuse chapter extraction and preserve missing chapters', async () => {
    const chapters = await getVersesBatch('French', 'Genesis', [1, 999]);
    expect(chapters[0].verses).toHaveLength(31);
    expect(chapters[1]).toEqual({
      bookName: 'Genesis',
      chapterNumber: 999,
      verses: [],
    });
  });

  test('batch reads an Old Testament chapter from the Bengali XML', async () => {
    const chapters = await getVersesBatch('Bengali', 'Joshua', [1]);

    expect(chapters[0]).toMatchObject({
      bookNumber: 6,
      bookName: 'Joshua',
      chapterNumber: 1,
    });
    expect(chapters[0].verses.length).toBeGreaterThan(0);
    expect(chapters[0].verses.every((verse) => typeof verse.text === 'string')).toBe(true);
    expect(chapters[0].verses.find((verse) => verse.verseNumber === 14)?.text.length).toBeGreaterThan(0);
  });

  test('reports a complete Bengali canon', async () => {
    const metadata = await getBibleMetadata('Bengali');

    expect(metadata.bookCount).toBe(66);
    expect(metadata.chapterCount).toBe(1189);
  });

  test('search safely skips empty Bengali verse nodes', async () => {
    await expect(
      searchVerses('Bengali', 'definitely-not-present-in-scripture', 5),
    ).resolves.toEqual([]);
  });
});

describe('getAllTranslations', () => {
  test('lists bundled translations with canonical ids', async () => {
    const list = await getAllTranslations();
    expect(Array.isArray(list)).toBe(true);
    expect(list.length).toBeGreaterThan(10);
    // Assert against a translation in the current free catalog, not the
    // removed NKJ edition (which must not be reintroduced to satisfy a test).
    expect(list.some((t) => t.id === 'Berean')).toBe(true);
  });
});

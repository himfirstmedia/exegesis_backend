import {
  buildExpectedVerseSets,
  collectCoveredVerseSets,
  auditStoredVerseRows,
  formatVerseRanges,
  summarizeCoverage,
} from './verseExplanationCoverage.js';

const xml = `<bible>
<book number="1" name="Genesis">
  <chapter number="1">
    <verse number="1">In the beginning</verse>
    <verse number="2">The earth was formless</verse>
    <verse number="3">God said, Let there be light</verse>
  </chapter>
  <chapter number="2">
    <verse number="1">Thus the heavens</verse>
    <verse number="2">By the seventh day</verse>
  </chapter>
</book>
<book number="19" name="Psalms">
  <chapter number="1">
    <verse number="1">Blessed is the man</verse>
    <verse number="2">His delight is in the law</verse>
  </chapter>
  <chapter number="9">
    <verse number="1">I will give thanks</verse>
    <verse number="4">You have upheld my just cause</verse>
  </chapter>
</book>
</bible>`;

const expected = buildExpectedVerseSets(xml);
const verseNumbers = covered => Object.fromEntries(
  [...covered].map(([book, chapters]) => [book, Object.fromEntries(
    [...chapters].map(([chapter, verses]) => [chapter, [...verses].sort((a, b) => a - b)]),
  )]),
);

describe('verse explanation coverage', () => {
  test('credits distinct BSB verses by creator, leaving gaps and empty chapters unattributed', () => {
    const { covered, contributors } = collectCoveredVerseSets([
      { bookName: 'Psalm', chapter: 9, verseNumber: 1, verseEnd: 3, createdBy: 'a' },
      { bookName: 'Psalms', chapter: 9, verseNumber: 1, createdBy: 'a' },
      { bookName: 'Psalms', chapter: 1, verseNumber: 2, createdBy: 'b' },
      { bookName: 'Psalms', chapter: 1, verseNumber: 1, createdBy: 'a' },
      { bookName: 'Genesis', chapter: 1, verseNumber: 1, createdBy: null },
    ]);
    const users = new Map([
      ['a', { firstName: 'Mary', lastName: 'Ann' }],
      ['b', { email: 'b@example.org' }],
    ]);
    const [genesis, psalms] = summarizeCoverage(expected, covered, { contributors, users }).books;
    expect(psalms.contributors).toEqual([
      { id: 'a', name: 'Mary Ann', count: 2 },
      { id: 'b', name: 'b@example.org', count: 1 },
    ]);
    expect(psalms.chapters[0].contributors).toMatchObject([
      { id: 'a', count: 1, verses: [1] }, { id: 'b', count: 1, verses: [2] },
    ]);
    expect(psalms.chapters[1]).toMatchObject({ missing: [4], contributors: [{ id: 'a', verses: [1] }] });
    expect(genesis.contributors[0].name).toBe('Unknown creator');
    expect(genesis.chapters[1].contributors).toEqual([]);
  });

  test('parses the expected verse sets from the bundled edition', () => {
    expect([...expected.keys()]).toEqual(['Genesis', 'Psalms']);
    expect([...expected.get('Genesis').keys()]).toEqual([1, 2]);
    expect([...expected.get('Genesis').get(1)]).toEqual([1, 2, 3]);
    expect([...expected.get('Psalms').get(9)]).toEqual([1, 4]);
  });

  test('a chapter is incomplete even when its highest verse is stored', () => {
    // Genesis 1 has verses 1 and 3 stored but not 2. A "max verse" check would
    // call this complete because verse 3 is the last verse of the chapter.
    const rows = [
      { bookName: 'Genesis', chapter: 1, verseNumber: 3 },
      { bookName: 'Genesis', chapter: 1, verseNumber: 1 },
      { bookName: 'Genesis', chapter: 2, verseNumber: 2 },
      { bookName: 'Genesis', chapter: 2, verseNumber: 1 },
      { bookName: 'Psalms', chapter: 1, verseNumber: 1 },
      { bookName: 'Psalms', chapter: 1, verseNumber: 2 },
      { bookName: 'Psalms', chapter: 9, verseNumber: 1 },
      { bookName: 'Psalms', chapter: 9, verseNumber: 4 },
    ];
    const { covered } = collectCoveredVerseSets(rows);
    const summary = summarizeCoverage(expected, covered);

    const genesis = summary.books.find(book => book.bookName === 'Genesis');
    expect(genesis.complete).toBe(false);
    expect(genesis.chapters.find(chapter => chapter.chapter === 1)).toMatchObject({
      complete: false,
      coveredVerses: 2,
      missingVerses: 1,
      missing: [2],
    });
    expect(genesis.chapters.find(chapter => chapter.chapter === 2).complete).toBe(true);

    expect(summary).toMatchObject({
      expectedVerses: 9,
      coveredVerses: 8,
      missingVerses: 1,
      expectedChapters: 4,
      completeChapters: 3,
      expectedBooks: 2,
      completeBooks: 1,
    });
    expect(summary.books.find(book => book.bookName === 'Psalms').complete).toBe(true);
  });

  test('stored rows are order-independent and ranges cover every verse', () => {
    const rows = [
      { bookName: 'psalms', chapter: 9, verseNumber: 1, verseEnd: 4 },
      { bookName: 'Genesis', chapter: 2, verseNumber: 1, verseEnd: 2 },
      { bookName: 'Genesis', chapter: 1, verseNumber: 2, verseEnd: 3 },
      { bookName: 'Genesis', chapter: 1, verseNumber: 1 },
      { bookName: 'Psalm', chapter: 1, verseNumber: 1, verseEnd: 2 },
    ];
    const { covered } = collectCoveredVerseSets(rows);
    expect(verseNumbers(covered)).toEqual({
      Genesis: { 1: [1, 2, 3], 2: [1, 2] },
      Psalms: { 1: [1, 2], 9: [1, 2, 3, 4] },
    });
    expect(summarizeCoverage(expected, covered)).toMatchObject({
      missingVerses: 0,
      completeBooks: 2,
      completeChapters: 4,
    });
  });

  test('unknown or malformed rows are reported or ignored, not counted', () => {
    const { covered, unknownBooks } = collectCoveredVerseSets([
      { bookName: 'Not a Bible book', chapter: 1, verseNumber: 1 },
      { bookName: 'Genesis', chapter: 1, verseNumber: 1, verseEnd: 0 },
    ]);
    expect([...unknownBooks]).toEqual(['Not a Bible book']);
    expect(verseNumbers(covered)).toEqual({});
  });

  test('summaries can be limited to requested books', () => {
    const { covered } = collectCoveredVerseSets([]);
    const summary = summarizeCoverage(expected, covered, { books: ['Psalms'] });
    expect(summary.books.map(book => book.bookName)).toEqual(['Psalms']);
    expect(summary).toMatchObject({
      expectedBooks: 1,
      expectedVerses: 4,
      coveredVerses: 0,
      missingVerses: 4,
      completeBooks: 0,
    });
  });

  test('reports stored verses outside the BSB and invalid coordinates', () => {
    const audit = auditStoredVerseRows([
      { bookName: 'Genesis', chapter: 1, verseNumber: 4 },
      { bookName: 'Genesis', chapter: 3, verseNumber: 1 },
      { bookName: 'Nowhere', chapter: 1, verseNumber: 1 },
      { bookName: 'Genesis', chapter: 1, verseNumber: 0 },
    ], expected);
    expect(audit.unexpected).toEqual([
      { bookName: 'Genesis', chapter: 1, verses: [4] },
      { bookName: 'Genesis', chapter: 3, verses: [1] },
    ]);
    expect(audit.invalidRows).toHaveLength(2);
  });

  test('formats missing verse numbers as compact ranges', () => {
    expect(formatVerseRanges([])).toBe('');
    expect(formatVerseRanges([9])).toBe('9');
    expect(formatVerseRanges([5, 3, 4, 9, 10, 12])).toBe('3–5, 9–10, 12');
  });
});

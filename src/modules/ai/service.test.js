import { generateNkjvStudy } from './service.js';
import { summarize } from './sentences.js';
import { profile } from './profile.js';

const source = {
  bibleVersion: 'Berean', bookName: 'Genesis', chapter: 1, verseNumber: 2,
  exegesis: { explanationText: "The earth was described as 'formless and void'.", applicationText: 'Trust God.' },
  studyMetadata: { introduction: 'Practical Introduction\nGod brings order.' },
  takeaways: ['God is present in darkness.\nA longer discussion follows.'],
  wordStudies: [{ strongsId: 'H8414', customDefinition: 'Desolation. More detail.' }],
  practicalApps: [{ applicationText: 'Trust God in uncertainty.\nAn example follows.' }],
  crossReferences: [
    { bookName: 'John', chapter: 1, verseNumber: 1, verseEnd: 2, referenceText: 'old text' },
    { bookName: 'John', chapter: 1, verseNumber: 9, referenceText: 'old text' },
  ],
};
const read = jest.fn(async (edition, book) => ({
  verses: book === 'John' ? [{ verseNumber: 1, text: 'First.' }, { verseNumber: 2, text: 'Second.' }]
    : [{ verseNumber: 2, text: edition === 'NKJV' ? 'The earth was without form, and void; and darkness fell.'
      : 'Now the earth was formless and void, and darkness fell.' }],
}));

test('aligns quoted phrases, preserves links and reads each reference chapter once', async () => {
  const original = structuredClone(source);
  const study = await generateNkjvStudy(source, read);
  expect(source).toEqual(original);
  expect(study).toMatchObject({
    bibleVersion: 'NKJV', generation: { sourceVersion: 'Berean' },
    exegesis: { explanationText: 'The earth was described as “without form, and void”.' },
    studyMetadata: { introduction: 'God brings order.', takeaways: ['God is present in darkness.'] },
    practicalApps: [{ applicationText: 'Trust God in uncertainty.' }],
    wordStudies: [{ strongsId: 'H8414', customDefinition: 'Desolation.' }],
    crossReferences: [{ referenceText: '1. First.\n2. Second.' }, { referenceText: '' }],
  });
  expect(read.mock.calls.filter(([, book]) => book === 'John')).toHaveLength(1);
});

test('Genesis 1:20 explains the actual fifth-day wording without changing the saved background', async () => {
  const record = { ...source, verseNumber: 20, wordStudies: [], crossReferences: [],
    studyMetadata: { introduction: 'God calls the waters to teem.', backgroundContext: 'Day five begins.' },
    exegesis: { explanationText: 'God fills the waters with living creatures.' } };
  const load = async edition => ({ verses: [{ verseNumber: 20, text: edition === 'NKJV'
    ? 'Let the waters abound with an abundance of living creatures, and let birds fly above the earth across the face of the firmament of the heavens.'
    : 'Let the waters teem with living creatures, and let birds fly above the earth in the open expanse of the sky.' }] });
  const study = await generateNkjvStudy(record, load);
  expect(study.studyMetadata.introduction).toContain('abound with an abundance');
  expect(study.studyMetadata.backgroundContext).toContain('firmament');
  expect(record.studyMetadata.introduction).toBe('God calls the waters to teem.');
  const different = await generateNkjvStudy(record, () => load('BSB'));
  expect(different.studyMetadata.backgroundContext).toBe('Day five begins.');
});

test('does not mislabel missing or partial Scripture, or adapt other editions', async () => {
  expect(await generateNkjvStudy({ ...source, verseEnd: 3 }, read)).toBeNull();
  expect(await generateNkjvStudy({ ...source, bibleVersion: 'KJV' }, read)).toBeNull();
  expect(await generateNkjvStudy(source, async () => { throw Error('offline'); })).toBeNull();
});

test('adapts a Revelation study and resolves a legacy Psalm citation from NKJV', async () => {
  const record = {
    ...source, bookName: 'Revelation', chapter: 22, verseNumber: 21, wordStudies: [],
    exegesis: { explanationText: 'Revelation closes with a blessing of grace.' },
    crossReferences: [{ bookName: 'Psalm', chapter: 23, verseNumber: 1 }],
  };
  const load = jest.fn(async (_edition, book) => ({
    verses: book === 'Psalms' ? [{ verseNumber: 1, text: 'The LORD is my shepherd; I shall not want.' }]
      : [{ verseNumber: 21, text: 'The grace of our Lord Jesus Christ be with you all. Amen.' }],
  }));
  const study = await generateNkjvStudy(record, load);
  expect(study).toMatchObject({ bookName: 'Revelation', bibleVersion: 'NKJV',
    exegesis: record.exegesis,
    crossReferences: [{ referenceText: 'The LORD is my shepherd; I shall not want.' }],
  });
  expect(load).toHaveBeenCalledWith('NKJV', 'Psalms', 23);
});

test('the learned summarizer returns a complete continuous passage without cutting a sentence', () => {
  const input = Array.from({ length: 12 }, (_, i) =>
    `Observation ${i} explains how the text describes the creation of the earth.`).join(' ');
  const summary = summarize(input, 'God created the earth.', profile.explanationText);
  expect(input).toContain(summary);
  expect(summary).toMatch(/^Observation \d+ .*earth\.$/);
  expect(summary.split(' ').length).toBeLessThanOrEqual(profile.explanationText.high);
  expect(summary.split(' ').length).toBeGreaterThan(45);
});

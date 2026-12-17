import { adaptReference } from './references.js';
import { annotateLink } from './data/links.js';
import { generateNkjvStudy } from './service.js';

test('repairs only an unavailable range whose stored text matches the entire starting verse', async () => {
  const row = { verseNumber: 2, verseEnd: 90, referenceText: 'Honouring one another.' };
  const read = async (version, ref) => ref.verseEnd ? '' :
    version === 'BSB' ? 'Honoring one another.' : 'Give preference to one another.';
  expect(await adaptReference(row, read)).toMatchObject({
    verseEnd: null, canonicalVerseEnd: 90, referenceText: 'Give preference to one another.',
  });
  expect(await adaptReference({ ...row, referenceText: 'Honoring' }, read))
    .toMatchObject({ verseEnd: 90, referenceText: '' });
});

test.each([
  ['1 Samuel', 1, 1, 'Zuphite / Ephrathite', ['H673']],
  ['Jonah', 1, 6, 'Captain רַב הַחֹבֵל – rav hachovel', ['H7227', 'H2259']],
  ['Genesis', 21, 34, 'Sojourner', ['H1481']],
  ['Genesis', 25, 19, 'Generational Continuity', ['H8435', 'H1121', 'H3205']],
  ['Genesis', 26, 27, 'From You – Eth/Im', ['H854']],
  ['Genesis', 7, 7, 'Escape', 'concept'],
  ['Genesis', 21, 28, 'Covenant Witness', 'concept'],
  ['Genesis', 31, 9, 'To Me – Li', 'grammatical-form'],
  ['Genesis', 34, 15, 'Us – First-Person Plural', 'grammatical-form'],
  ['Numbers', 17, 6, 'Aaron’s Staff — Divine Confirmation Awaited', ['H4294', 'H175']],
])('limits annotations to the matching single verse and heading: %s %i:%i', (bookName, chapter, verseNumber, surfaceText, result) => {
  const record = { bookName, chapter, verseNumber };
  const row = { surfaceText };
  const annotated = annotateLink(record, row);
  if (Array.isArray(result)) expect(annotated).toMatchObject({ strongsIds: result, linkSource: 'morphhb' });
  else expect(annotated).toEqual({ surfaceText, studyKind: result });
  expect(annotateLink({ ...record, verseEnd: verseNumber + 1 }, row)).toBe(row);
  const linked = { ...row, strongsId: 'H1' };
  expect(annotateLink(record, linked)).toBe(linked);
});

test('recovers application detail and distinguishes dictionary glosses from unmatched quotes', async () => {
  const study = await generateNkjvStudy({
    bookName: 'Genesis', chapter: 1, verseNumber: 1, bibleVersion: 'BSB',
    exegesis: { explanationText: 'God created the heavens.', applicationText: 'Notice the “creation.' },
    practicalApps: [{ applicationText: 'Remember the Creator\nThank God for His work.' }],
    wordStudies: [{ surfaceText: 'Created', strongsId: 'H1254', customDefinition: 'The verb means “made”.' }],
  }, async version => ({ verses: [{ verseNumber: 1, text: version === 'BSB' ? 'God made the heavens.' : 'God created the heavens.' }] }));
  expect(study.takeaways).toEqual(['Thank God for His work.']);
  expect(study.generation.quality.issues).toContainEqual({ field: 'exegesis.applicationText', code: 'check-grammar' });
  expect(study.generation.quality.issues).not.toContainEqual(expect.objectContaining({ code: 'check-quotation' }));
});

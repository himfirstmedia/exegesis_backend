import { analyzePassage } from './passage.js';
import { generateNkjvStudy } from './service.js';
import { buildReaderPlan } from '../reader-stream/plan.js';

const generate = (bsb, nkjv, explanationText, extra = {}) => generateNkjvStudy({
  bookName: 'Genesis', chapter: 1, verseNumber: 1, bibleVersion: 'BSB',
  exegesis: { explanationText }, ...extra,
}, async version => ({ verses: [{ verseNumber: 1, text: version === 'NKJV' ? nkjv : bsb }] }));

it('keeps the authored interpretation and covers a new contrast even without a corresponding source clause', async () => {
  const study = await generate('Therefore, there is now no condemnation for those who are in Christ Jesus.',
    'There is therefore now no condemnation to those who are in Christ Jesus, who do not walk according to the flesh, but according to the Spirit.',
    'Paul points to the freedom found in Christ Jesus.');
  expect(study.explanation).toContain('Paul points to the freedom');
  expect(study.explanation).toMatch(/Spirit.*conduct.*flesh/);
  expect(study.generation.quality).toMatchObject({ changes: { reordered: 2, added: 1 }, unresolved: [] });
});

it('distinguishes repeated occurrences of a single linked root and preserves both links', async () => {
  const study = await generate('He will crush your head, and you will strike his heel.',
    'He shall bruise your head, and you shall bruise His heel.',
    'The words “crush your head” and “strike his heel” describe different wounds.', {
      wordStudies: ['Crush', 'Strike'].map((word, id) => ({ id, strongsId: 'H7779', surfaceText: `${word} — shuph` })),
    });
  expect(study.explanation).toContain('“bruise your head” and “bruise His heel”');
  expect(study.wordStudies.map(w => [w.id, w.strongsId, w.surfaceTextGloss])).toEqual([[0, 'H7779', 'Bruise'], [1, 'H7779', 'Bruise']]);
  expect(study.wordStudies[1].customDefinition).toMatch(/same Hebrew verb/);
});

it('preserves complete quotation boundaries while reordering a statement', async () => {
  const study = await generate('We know that God works all things together for the good of those who love Him.',
    'We know that all things work together for good to those who love God.',
    'The statement God works all things together for the good reveals His purpose.');
  expect(study.explanation).toBe('The statement “all things work together for good” reveals His purpose.');
});

it('uses edition XML in linked dictionary citations and keeps Scripture out of localization jobs', async () => {
  const target = 'And God called the firmament Heaven.';
  const study = await generate('God called the expanse sky.', target, 'God gives the expanse a name—sky.', {
    wordStudies: [{ strongsId: 'H8064', surfaceText: 'Sky — shamayim', strongs: {
      crossReferences: 'Genesis 1:1', verseReferences: [{ bookName: 'Genesis', chapter: 1, verse: 1, verseText: 'old' }],
    } }],
  });
  expect(study.explanation).toBe('God gives the firmament a name—Heaven.');
  const [word] = study.wordStudies;
  expect(word.surfaceTextGloss).toBe('Heaven');
  expect(word.strongs.verseReferences[0].verseText).toBe(target);
  expect(word.strongs.crossReferenceDetails[0].verseText).toBe(target);
  const plan = buildReaderPlan(study, ['verseText', 'exegesis', 'wordStudies']);
  expect(plan.jobs.map(job => job.key)).not.toEqual(expect.arrayContaining(['verseText']));
  expect(plan.render(plan.jobs.map(job => job.text)).verseText).toBe(target);
});

it('flags missing content and ungrounded additions rather than inventing commentary', async () => {
  const study = await generate('They rested.', 'They rested. Then messengers arrived from a distant city.',
    'They stopped to rest.', { themes: [{ themeName: '' }] });
  expect(study.explanation).toBe('They stopped to rest.');
  expect(study.generation.quality).toMatchObject({ requiresReview: true, unresolved: ['Then messengers arrived from a distant city'] });
  expect(study.generation.quality.issues).toContainEqual({ field: 'themes.0.themeName', code: 'missing' });
  expect(analyzePassage('He left.\nThey came.', 'He came.\nThey left.').changes.map(c => c.kind))
    .toEqual(['changed', 'changed']);
});

it('rejects false direct NKJV quotations even in supporting sections', async () => {
  const result = await generate('They rested.', 'They rested.', 'They stopped to rest.', {
    studyMetadata: { finalThoughts: 'The NKJV says, “They did not rest.”' },
  });
  expect(result).toBeNull();
});

import { completeWordStudySurface, withOriginalHeadword, withOriginalStudyHeadword } from './originalHeadword.js';

it('restores Hebrew for Praise using the padded ID and keeps the authored romanization and notes', () => {
  const entry = {
    strongsId: 'h03034', originalWord: null, transliteration: null, language: 'greek',
    hasDictionaryEntry: false, contextualStudies: [{ surfaceText: 'Praise - yadah', customDefinition: 'To praise.' }],
  };
  expect(withOriginalHeadword(entry)).toEqual({
    ...entry, originalWord: 'יָדָה', transliteration: 'yadah', language: 'hebrew',
  });
  expect(entry.originalWord).toBeNull();
});

it('fills a Greek headword from its exact ID without guessing suffixes', () => {
  const entry = { strongsId: 'G02398', language: 'greek', originalWord: 'idios' };
  expect(withOriginalHeadword(entry)).toMatchObject({ originalWord: 'ἴδιος', transliteration: 'idios' });
  const unknown = { ...entry, strongsId: 'G2398A' };
  expect(withOriginalHeadword(unknown)).toBe(unknown);
});

it.each([
  ['G4678', 'σοφία', 'sophia', 'greek'],
  ['H3467', 'יָשַׁע', 'yasha', 'hebrew'],
  ['H1288', 'בָּרַךְ', 'barak', 'hebrew'],
  ['H1254', 'בָּרָא', 'bara', 'hebrew'],
])('keeps the existing headword for %s', (strongsId, originalWord, transliteration, language) => {
  const saved = { strongsId, originalWord, transliteration, language };
  expect(withOriginalHeadword(saved)).toBe(saved);
});

it('adds original script to single-ID verse notes without fabricating a dictionary relation', () => {
  const word = { surfaceText: 'Praise - yadah', strongsIds: ['H3034'], strongs: null };
  expect(withOriginalStudyHeadword(word)).toMatchObject({
    ...word, surfaceTextGloss: 'Praise', surfaceTextOriginal: 'יָדָה (yadah)',
  });
  const phrase = withOriginalStudyHeadword({ ...word, strongsIds: ['H3034', 'H1288'] });
  expect(phrase.surfaceTextOriginal).toBe('yadah');
  expect(phrase.linkedHeadwords).toEqual([expect.stringMatching(/\p{Script=Hebrew}/u), expect.stringMatching(/\p{Script=Hebrew}/u)]);
  expect(withOriginalStudyHeadword({ ...word, surfaceText: 'Praise — יָדָה (yadah)' }).surfaceTextOriginal)
    .toBe('יָדָה (yadah)');
});

it('completes an editor heading once without changing its links or definition', () => {
  const original = { surfaceText: 'Praise — yadah', strongsId: 'H03034', customDefinition: 'To give thanks.' };
  const completed = completeWordStudySurface(original);
  expect(completed).toEqual({ ...original, surfaceText: 'Praise — יָדָה (yadah)' });
  expect(completeWordStudySurface(completed)).toBe(completed);
});

it('keeps author text after a dash and leaves ambiguous or already authored headings alone', () => {
  const word = { surfaceText: 'Praise — with gratitude', strongsId: 'H3034' };
  const completed = completeWordStudySurface(word);
  expect(completed.surfaceText).toBe('Praise — with gratitude — יָדָה (yâdâh)');
  expect(withOriginalStudyHeadword(completed)).toMatchObject({
    surfaceTextGloss: 'Praise — with gratitude', surfaceTextOriginal: 'יָדָה (yâdâh)',
  });
  for (const row of [
    { ...word, strongsId: 'H3034/H1288' },
    { ...word, strongsId: 'H3034/H0000' },
    { ...word, strongsId: 'H3034A' },
    { ...word, surfaceText: 'Praise — יוֹדֶה' },
  ]) expect(completeWordStudySurface(row)).toBe(row);
});

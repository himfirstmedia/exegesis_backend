import { editionWording } from './wording.js';

test('recognizes parallel-edition wording only with unambiguous anchors', () => {
  const quote = 'Notice “acceptance of persons.”';
  const source = 'They showed favoritism to him.';
  expect(editionWording(source, 'They showed partiality to him.').adapt(quote)).toBe('Notice “partiality.”');
  expect(editionWording(source, 'They showed kindness to him.').adapt(quote)).toBe(quote);
  expect(editionWording(source, 'Partiality was shown; partiality remained.').adapt(quote)).toBe(quote);
});

test('keeps reader paraphrases tied to one verse and preserves XML capitalization', () => {
  const quote = 'Notice “calm waters.”';
  expect(editionWording('Quiet waters.', 'Still waters.').adapt(quote)).toBe('Notice “Still waters.”');
  expect(editionWording('Quiet waters.\nA field.', 'A field.\nStill waters.').adapt(quote)).toBe(quote);
});

test('does not turn a negative command into a positive Strong’s heading', () => {
  const wording = editionWording('Do not walk there.', 'Walk here.');
  expect(wording.study({ surfaceText: 'Do not walk', strongsId: 'G4043' }).alignment).toBe('source');
});

test('changes the article, unquoted phrase and study label together without mutating the Hebrew link', () => {
  const wording = editionWording('And God said, “Let there be an expanse between the waters.”',
    'Then God said, “Let there be a firmament in the midst of the waters.”');
  expect(wording.adapt('The phrase And God said introduces an expanse.')).toBe(
    'The phrase “Then God said” introduces a firmament.');
  const entry = { surfaceText: 'Expanse   raqia', strongsId: 'H7549', strongs: { originalWord: 'רָקִיעַ' } };
  expect(wording.study(entry)).toMatchObject({
    surfaceText: 'Firmament — raqia', canonicalSurfaceText: 'Expanse   raqia',
    surfaceTextGloss: 'Firmament', surfaceTextOriginal: 'raqia', strongsId: 'H7549', strongs: entry.strongs,
  });
  expect(entry.surfaceText).toBe('Expanse   raqia');
});

test('requires both editions to support a wording change and leaves other quotations alone', () => {
  const wording = editionWording('The serpent was more crafty than any beast.',
    'The serpent was more cunning than any beast.');
  expect(wording.adapt('It was “more crafty” than any beast. “An expanse” occurs elsewhere.'))
    .toBe('It was “more cunning” than any beast. “An expanse” occurs elsewhere.');
  expect(editionWording('A crafty man.', 'A wise man.').adapt('The crafty man.')).toBe('The crafty man.');
});

test('uses an anchored definition match without assuming that a pronoun is a Hebrew name', () => {
  const wording = editionWording('They summoned Isaac to the gate.', 'They called him to the gate.');
  expect(wording.study({ surfaceText: 'Isaac — Yitschaq', customDefinition: 'The name given to him.' }))
    .toMatchObject({ surfaceTextGloss: 'Isaac (BSB)' });
  const match = editionWording('They summoned the man.', 'They called the man.');
  expect(match.study({ surfaceText: 'Summoned — qara', customDefinition: 'Called or invited.' }))
    .toMatchObject({ surfaceTextGloss: 'Called' });
});

test('uses the NKJV death formula for Jared without changing the name or inserting another patriarch', () => {
  const wording = editionWording('So Jared lived a total of 962 years, and then he died.',
    'So all the days of Jared were nine hundred and sixty-two years; and he died.');
  expect(wording.adapt('The account of Jared closes with “and then he died.”'))
    .toBe('The account of Jared closes with “and he died.”');
});

test('explains a changed command using the actual phrase without corrupting an idiom', () => {
  const wording = editionWording('Leave your country.', 'Get out of your country.');
  const paragraph = wording.adapt('Abram was called to leave behind what he knew.');
  expect(paragraph).toContain('leave behind');
  const study = wording.study({ surfaceText: 'Leave — yalak', customDefinition: 'Meaning to go or depart.' });
  expect(wording.explainTerm(paragraph, [study])).toBe('Here “Get out of” means to go or depart.');
  expect(wording.explainTerm('The command “Get out of” opens the verse.', [study])).toBe('');
});

test('uses corpus evidence only in the matching passage and avoids reversing polarity', () => {
  const wording = editionWording('His anger was great.', 'His wrath was great.');
  expect(wording.study({ surfaceText: 'Anger — aph' }).surfaceTextGloss).toBe('Wrath');
  const different = editionWording('His anger was great.', 'His sorrow was great.');
  expect(different.study({ surfaceText: 'Anger — aph' }).surfaceTextGloss).toBe('Anger (BSB)');
  const negative = editionWording('He said anything about it.', 'He said nothing about it.');
  expect(negative.adapt('The word “anything” matters.')).toBe('The word “anything” (BSB) matters.');
});

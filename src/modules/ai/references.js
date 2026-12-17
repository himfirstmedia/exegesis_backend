import { normalize, contains } from './passage.js';
import { candidates } from './sentences.js';
import { editionWording } from './wording.js';
import { referenceNotes } from './data/referenceNotes.js';

const comparable = text => normalize(text).replace(/\bhonouring\b/g, 'honoring');

export async function adaptReference(row, read) {
  let referenceText = await read('NKJV', row);
  let ref = row;
  if (!referenceText && row.verseEnd != null && row.referenceText?.trim()) {
    // Some imports put an unrelated end number on a single-verse quotation.
    // Never truncate a real range or match only the start of an excerpt.
    const single = { ...row, verseEnd: null };
    const original = await read('BSB', single);
    if (original && comparable(original) === comparable(row.referenceText)) {
      referenceText = await read('NKJV', single);
      if (referenceText) ref = { ...single, canonicalVerseEnd: row.verseEnd };
    }
  }
  const lines = (row.commentary || '').trim().split(/\n+/);
  // Some commentators put the quoted passage above their actual explanation.
  const body = lines.length > 1 && (/^[“"]/.test(lines[0]) ||
    /[“"]/.test(lines[0]) || /^Explanation:/i.test(lines[1]) ||
    (row.referenceText && comparable(row.referenceText).startsWith(comparable(lines[0]).slice(0, 36))))
    ? lines.slice(1).join(' ') : lines.join(' ');
  const clean = body.replace(/^.*?”(?=This (?:passage|verse) )/, '')
    .replace(/^Explanation:\s*/i, '').replace(/\.([A-Z][a-z])/g, '. $1');
  let commentary = candidates(clean, '')[0]?.sentence || '';
  if (!commentary && referenceText) {
    const note = referenceNotes[`${row.bookName} ${row.chapter}:${row.verseNumber}`];
    if (note && contains(referenceText, note[0])) commentary = note[1];
  } else if (commentary && referenceText) {
    const source = await read('BSB', ref);
    if (source) commentary = editionWording(source, referenceText).adapt(commentary);
  }
  return { ...ref, referenceText, commentary };
}

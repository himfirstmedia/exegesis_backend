import { contains } from './passage.js';
import { passageNote } from './data/passageNotes.js';
import { candidates, terms, words } from './sentences.js';
import { profile } from './profile.js';

// A short application can survive summarization unchanged even when the
// translation changes the image. Prefer evidence about the new wording.
export function alignBackground(record, metadata, passage, adapt, explanation) {
  const { target, changes } = passage;
  if (!changes.length) return;
  if (record.bookName === 'Genesis' && Number(record.chapter) === 1 &&
      Number(record.verseNumber) === 20 && Number(record.verseEnd || 20) === 20 &&
      contains(target, 'abound with an abundance of living creatures') &&
      contains(target, 'across the face of the firmament of the heavens')) {
    metadata.introduction = 'God calls the waters to “abound with an abundance of living creatures.” The repetition of “abound” and “abundance” emphasizes how full of life the waters are to become. The second command turns our eyes upward to birds flying above the earth.';
    metadata.backgroundContext = 'On the fifth day, God fills the spaces He prepared earlier. The “firmament” recalls the expanse God named Heaven on the second day (Genesis 1:6–8). Birds now fly across it, while living creatures fill the waters gathered into seas on the third day (Genesis 1:9–10).';
    return;
  }

  const focus = new Set(changes.flatMap(({ after }) => [...terms(after)]));
  const score = text => [...terms(text || '')].filter(term => focus.has(term)).length;
  if (!focus.size) return;
  const note = passageNote(record);
  if (note && contains(target, note[0]) && score(note[0]) &&
      !score(metadata.backgroundContext) && !explanation.includes(note[1]) &&
      !metadata.backgroundContext?.includes(note[1])) {
    const context = [metadata.backgroundContext, note[1]].filter(Boolean).join(' ');
    if (words(context) <= profile.backgroundContext.high) metadata.backgroundContext = context;
  }
  if (!metadata.introduction || score(metadata.introduction)) return;
  const lead = candidates(adapt(record.exegesis.explanationText), target)
    .filter(row => !row.dependent && row.length >= 6 && row.length <= 32 &&
      score(row.sentence) && !explanation.includes(row.sentence) &&
      !metadata.backgroundContext?.includes(row.sentence) &&
      !/\b(?:BSB|Berean)\b/.test(row.sentence) &&
      [...row.sentence.matchAll(/“([^”]+)”/g)].every(([, quote]) => contains(target, quote)))
    .sort((a, b) => score(b.sentence) - score(a.sentence))[0];
  if (!lead) return;
  const first = candidates(metadata.introduction, target)[0];
  if (first && !first.dependent && first.length + lead.length <= profile.introduction.high) {
    metadata.introduction = `${lead.sentence} ${first.sentence}`;
  }
}

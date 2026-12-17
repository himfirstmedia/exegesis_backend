import { candidates, terms } from './sentences.js';
import { expressions } from './data/expressions.js';
import { functional } from './data/grammar.js';
import { passageNote } from './data/passageNotes.js';

export const tokenize = text => [...text.matchAll(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)]
  .map(m => ({ key: m[0].toLowerCase().replaceAll('’', "'"), start: m.index, end: m.index + m[0].length }));
export const keys = text => tokenize(text).map(t => t.key);
export const normalize = text => keys(text).join(' ');
export const contains = (text, phrase) => ` ${normalize(text)} `.includes(` ${normalize(phrase)} `);

// Preserve occurrence positions. Set subtraction alone loses repeated verbs,
// and treats "God works all things" and "all things work" as equivalent.
function differences(source, target) {
  const a = tokenize(source);
  const b = tokenize(target);
  const widths = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      widths[i][j] = a[i].key === b[j].key ? widths[i + 1][j + 1] + 1
        : Math.max(widths[i + 1][j], widths[i][j + 1]);
    }
  }
  const changes = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (a[i]?.key === b[j]?.key) { i++; j++; continue; }
    const left = i, right = j;
    while ((i < a.length || j < b.length) && a[i]?.key !== b[j]?.key) {
      if (i < a.length && (j === b.length || widths[i + 1][j] >= widths[i][j + 1])) i++;
      else j++;
    }
    const before = i > left ? source.slice(a[left].start, a[i - 1].end) : '';
    const after = j > right ? target.slice(b[right].start, b[j - 1].end) : '';
    const moved = after && contains(source, after) || before && contains(target, before);
    changes.push({ before, after, kind: moved ? 'reordered' : !before ? 'added' : !after ? 'omitted' : 'changed' });
  }
  return changes;
}

const content = text => [...terms(text)].filter(word => !/^(and|there|which|have|shall|then|were|will|their|them|him|according|those|these)$/.test(word));
const root = word => word.replace(/(?:ing|ed|s)$/, '');
const hits = (text, words) => {
  const seen = new Set(content(text).map(root));
  return words.filter(word => seen.has(root(word))).length;
};

export function analyzePassage(source, target) {
  // A multi-verse study must not align a word in v.1 to a word in v.2.
  const sources = source.split('\n');
  const targets = target.split('\n');
  const changes = targets.flatMap((line, i) => differences(sources[i] || '', line));
  const clauses = targets.flatMap(line => line.split(/[,;:.!?]+|\s+(?=but\s|yet\s)/i))
    .map(part => part.trim()).filter(part => content(part).length);
  const additions = changes.filter(({ after, before, kind }) =>
    !(/^\d+$/.test(before) && /\b(hundred|thousand|million|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/i.test(after)) &&
    kind !== 'reordered' && content(after).length >= 2 &&
    keys(after).length - keys(before).length >= 4 && keys(after).length >= 5);
  const focus = [...new Set(changes.flatMap(c => content(c.after)))];
  const clauseTerms = clauses.map(content);
  const coverage = text => {
    const seen = new Set(content(text).map(root));
    const matches = term => seen.has(root(term));
    const covered = clauseTerms.filter(words => words.some(matches)).length;
    return covered / Math.max(1, clauses.length) +
      focus.filter(matches).length / Math.max(1, focus.length);
  };
  return { source, target, changes, clauses, additions, coverage };
}

// A material addition may not be discussed in the BSB paragraph. Prefer
// authored context and handle explicit grammatical contrasts and testimony
// statements only when the actual target text supplies both sides.
export function coverAdditions(analysis, paragraph, evidence, record) {
  const unresolved = [];
  const notes = [];
  const sentences = analysis.additions.length ? candidates(evidence, analysis.target) : [];
  const note = passageNote(record);
  for (const { after, before } of analysis.additions) {
    const words = content(after).filter(word => !functional.test(word));
    if (!words.length) continue;
    const covered = text => hits(text, words) >= Math.ceil(words.length * 0.7);
    if (covered(paragraph)) continue;
    const walk = after.match(/do not walk according to the (flesh),?\s+but according to the (Spirit)/i);
    const witness = after.match(/(?:bear witness|testify) in heaven:\s*(.+?);\s*and these three are one/i);
    if (note && contains(analysis.target, note[0]) &&
        (hits(note[0], words) || hits(note[1], words) || (note[2] && contains(after, note[2])))) {
      notes.push(note[1]);
    } else if (/bear witness on earth/i.test(after) && contains(analysis.target, 'the Spirit the water and the blood')) {
      notes.push('The Spirit, the water, and the blood are presented as witnesses on earth. Their agreement gives a united testimony about Jesus Christ.');
    } else if (walk) {
      notes.push(`The contrast between the ${walk[1]} and the ${walk[2]} describes two ways of living. To walk according to the ${walk[2]} is to let the ${walk[2]} guide one’s conduct rather than follow the desires of the ${walk[1]}.`);
    } else if (witness) {
      notes.push(`The heavenly witnesses are ${witness[1]}. The closing words “these three are one” emphasize their unity in bearing witness.`);
    } else {
      const idiom = expressions.find(([pattern]) => {
        const phrase = analysis.target.match(pattern)?.[0];
        return phrase && hits(phrase, words) > 0 && normalize(phrase).split(' ').some(w => !functional.test(w) && keys(after).includes(w));
      });
      if (idiom) { notes.push(idiom[1]); continue; }
      // A longer rendering often restates an existing BSB clause. Only use
      // its authored exposition when the old and new phrases share context.
      const sourceTerms = content(before).filter(word => !functional.test(word));
      const bridge = text => sourceTerms.length && hits(text, sourceTerms) >= Math.ceil(sourceTerms.length * 0.7)
        && hits(text, words) >= Math.ceil(words.length / 2);
      if (bridge(paragraph)) continue;
      const match = sentences.find(row =>
        !row.dependent && (covered(row.sentence) || bridge(row.sentence)) && !paragraph.includes(row.sentence) &&
        !/\b(?:Berean|BSB)\b/i.test(row.sentence) && row.length >= 7 && row.length <= 45 &&
        !/^(?:Means?|Meaning|Refers to)\b/i.test(row.sentence));
      if (match) notes.push(match.sentence);
      else unresolved.push(after);
    }
  }
  const lead = notes.length && /bear witness in heaven/i.test(analysis.target);
  return { paragraph: (lead ? [...new Set(notes), paragraph] : [paragraph, ...new Set(notes)]).join(' '), unresolved };
}

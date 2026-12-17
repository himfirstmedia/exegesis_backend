import { createRequire } from 'node:module';
import { canonicalStrongsId, hasInvalidStrongsIds, parseStrongsIds, strongsText } from '../shared-study/normalization.js';
import { withWordStudyGloss } from './surfaceText.js';

const lexicon = createRequire(import.meta.url)('./data/headwords.json');
const scripts = { hebrew: /(?=\p{L})\p{Script=Hebrew}/u, greek: /(?=\p{L})\p{Script=Greek}/u };
const languageFor = id => id.startsWith('H') ? 'hebrew' : 'greek';
const romanKey = value => value.normalize('NFKD').toLowerCase().replace(/[^\p{Script=Latin}]/gu, '');

function preferredRomanization(current, canonical) {
  const display = current?.trim().replace(/^(?:Hebrew|Greek)\s*:\s*/i, '');
  return display && romanKey(display) === romanKey(canonical) ? display : canonical;
}

/** Fill a missing lemma for display, without changing a stored dictionary row. */
export function withOriginalHeadword(entry) {
  const id = canonicalStrongsId(entry?.strongsId);
  if (!id) return entry;
  const language = languageFor(id);
  const result = entry.language === language ? entry : { ...entry, language };
  const script = scripts[language];
  if (script.test(entry.originalWord ?? '')) return result;

  const study = entry.contextualStudies?.[0];
  const authored = study?.surfaceTextOriginal || withWordStudyGloss(study)?.surfaceTextOriginal;
  if (!entry.originalWord?.trim() && script.test(authored ?? '')) return result;
  const headword = lexicon[id];
  if (!headword) return result;

  const [originalWord, romanization] = headword;
  return {
    ...result,
    originalWord,
    transliteration: entry.transliteration?.trim() ||
      preferredRomanization(authored || entry.originalWord, romanization),
  };
}

/** Supply a display heading for a single linked verse-study word, even when
 * that Strong’s ID has no dictionary row. Do not assign a lemma to a phrase
 * with multiple links, or substitute it for an authored original form. */
export function withOriginalStudyHeadword(item) {
  const word = item?.surfaceTextGloss !== undefined ? item : withWordStudyGloss(item);
  if (!word || typeof word !== 'object' || Array.isArray(word)) return word;
  const authored = item.surfaceTextOriginal || word.surfaceTextOriginal;
  const [id, ...otherIds] = parseStrongsIds(strongsText(word));
  if (otherIds.length) {
    // Display linked lemmas individually, never reconstruct a phrase from ID order.
    const linkedHeadwords = [id, ...otherIds].flatMap(key => {
      const pair = lexicon[key];
      return pair ? [`${pair[0]} (${pair[1]})`] : [];
    });
    return linkedHeadwords.length ? { ...word, linkedHeadwords } : word;
  }
  if (!id || !lexicon[id]) return word;
  const script = scripts[languageFor(id)];
  if (script.test(authored ?? '') || script.test(word.strongs?.originalWord ?? '')) return word;

  const [original, romanization] = lexicon[id];
  const transliteration = preferredRomanization(authored, romanization);
  return {
    ...word,
    surfaceTextOriginal: transliteration ? `${original} (${transliteration})` : original,
    ...(canonicalStrongsId(word.strongs?.strongsId) === id && {
      strongs: { ...word.strongs, language: languageFor(id), originalWord: original,
        transliteration: word.strongs.transliteration?.trim() || transliteration },
    }),
  };
}

/** Complete an editor heading without editing its contextual definition or links. */
export function completeWordStudySurface(item) {
  if (typeof item?.surfaceText !== 'string' || !item.surfaceText.trim()) return item;
  const raw = item.surfaceText.trim();
  if (scripts.hebrew.test(raw) || scripts.greek.test(raw)) return item;

  const links = strongsText(item);
  const [id, ...others] = parseStrongsIds(links);
  if (!id || others.length || hasInvalidStrongsIds(links) || !lexicon[id]) return item;
  const [original, romanization] = lexicon[id];
  const { surfaceTextGloss, surfaceTextOriginal } = withWordStudyGloss(item);
  const roman = preferredRomanization(surfaceTextOriginal, romanization);
  // Move an existing romanization beside the lemma only if it matches this
  // entry. A dash can also introduce part of the editor’s own label.
  const gloss = surfaceTextGloss && surfaceTextOriginal && romanKey(surfaceTextOriginal.replace(/^(?:Hebrew|Greek)\s*:\s*/i, '')) === romanKey(romanization)
    ? surfaceTextGloss : raw;
  const heading = roman ? `${original} (${roman})` : original;
  return { ...item, surfaceText: `${gloss} — ${heading}` };
}

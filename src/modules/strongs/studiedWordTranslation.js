import { prisma } from '../../config/db.js';
import { normalizeLanguage, translateMany } from '../../utils/translator.js';
import { splitSurfaceText } from './surfaceText.js';
import { parseStrongsIds, strongsAliases } from '../shared-study/normalization.js';

export function parseStudiedWords(value) {
  try {
    const words = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(words) ? words.filter(word => word && typeof word === 'object' && !Array.isArray(word)) : [];
  } catch {
    return [];
  }
}

// These English surface forms are ambiguous even with a dictionary definition
// beside them. Give the provider the biblical sense of the saved word.
const contextualGloss = (gloss, strongsId) => {
  if (strongsId === 'H3068' && /^lord$/i.test(gloss)) return 'Jehovah';
  if (strongsId === 'H2637' && /^want$/i.test(gloss)) return 'to lack';
  return gloss;
};

/** Localize labels in a batch while preserving the entire saved word record. */
export async function localizeStudiedWordGroups(groups, requestedLanguage) {
  const language = normalizeLanguage(requestedLanguage);
  const words = groups.map(parseStudiedWords);
  if (language === 'en' || !words.some(group => group.length)) return words;

  const rows = words.flatMap(group => group.map(word => ({
    word,
    id: parseStrongsIds(word.strongsId)[0],
    ...splitSurfaceText(word.surfaceText),
  }))).filter(row => row.gloss && /\p{Script=Latin}/u.test(row.gloss));
  const ids = [...new Set(rows.map(({ id }) => id).filter(Boolean))];
  if (!rows.length) return words;
  let timer;
  const configuredBudget = Number(process.env.JOURNAL_TRANSLATION_TIMEOUT_MS);
  const budget = Number.isFinite(configuredBudget) && configuredBudget > 0 ? configuredBudget : 6000;
  const translate = async () => {
    const dictionary = ids.length ? await prisma.strongsDictionary.findMany({
      where: { strongsId: { in: [...new Set(ids.flatMap(strongsAliases))] } },
      select: { strongsId: true, shortDefinition: true },
    }).catch(() => []) : [];
    const definitions = new Map(dictionary.map(entry => [entry.strongsId, entry.shortDefinition]));
    const inputs = rows.map(({ id, gloss }) => {
      const dictionaryId = id && strongsAliases(id).find(alias => definitions.has(alias));
      const context = definitions.get(dictionaryId)?.slice(0, 160);
      const meaning = contextualGloss(gloss, id);
      return context ? `Bible word (${context}): [${meaning}]` : `Bible word: [${meaning}]`;
    });
    const unique = [...new Set(inputs)];
    const values = await translateMany(unique, language, { source: 'auto', preferGoogle: true, qualityRetry: true });
    const labels = new Map(unique.map((input, index) => [
      input, values[index]?.match(/[\[［【]([^[\]［］【】]+)[\]］】]\s*[.!。]?\s*$/u)?.[1]?.trim(),
    ]));
    return new Map(rows.map(({ word, gloss, original }, index) => {
      const label = labels.get(inputs[index]);
      return [word, label && label.toLowerCase() !== gloss.toLowerCase()
        ? [label, original].filter(Boolean).join(' — ') : null];
    }));
  };
  const display = await Promise.race([
    translate().catch(() => new Map()),
    new Promise(resolve => { timer = setTimeout(() => resolve(new Map()), budget); }),
  ]).finally(() => clearTimeout(timer));
  return words.map(group => group.map(word => display.get(word) ? { ...word, displayLabel: display.get(word) } : word));
}

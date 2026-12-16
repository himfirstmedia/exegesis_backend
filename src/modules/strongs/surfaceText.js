/**
 * Admin word studies combine a reader-language gloss with the original-language
 * word and a transliteration, for example:
 *
 *   "Give Thanks — יָדָה (yadah)"
 *   "Returned / Came בּוֹא – bo"
 *
 * The gloss is the part that may be translated; the original script and the
 * transliteration are canonical and must be preserved verbatim. Splitting here
 * (before the reader stream) keeps every surface consistent across Browse
 * lists, Browse details and the Study tab.
 */

// Hebrew (incl. points) and Greek (incl. extended) blocks are canonical words,
// never reader prose.
const ORIGINAL_SCRIPT = /[\u0370-\u03FF\u1F00-\u1FFF\u0590-\u05FF]+/gu;
const LATIN_TEXT = /^[\p{Script=Latin}\p{Script=Common}\p{M}\p{N}\p{P}\p{S}\s]+$/u;

export const WORD_STUDY_GLOSS_OPTIONS = {
  preferGoogle: true, qualityRetry: true, requireChanged: true, throwOnFailure: true,
};

/** Drop an original-language word that was saved inside the English gloss. */
const stripOriginalScript = value => value
  .replace(ORIGINAL_SCRIPT, ' ')
  .replace(/\s+/g, ' ')
  .replace(/^[\s,;:/|·-]+|[\s,;:/|·-]+$/g, '')
  .trim();

/**
 * Some editors save "Created  בָּרָא bara" with no dash separator. Keep the
 * leading Latin meaning as the gloss and leave the original script plus its
 * transliteration canonical.
 */
const leadingLatinGloss = text => {
  const match = text.match(/^([\p{Script=Latin}\p{Script=Common}\p{M}\p{N}\p{P}\p{S}\s]+?)(?=[\u0370-\u03FF\u1F00-\u1FFF\u0590-\u05FF])/u);
  if (!match) return null;
  const gloss = stripOriginalScript(match[1]);
  if (!gloss || !/[A-Za-z]/.test(gloss)) return null;
  const original = text.slice(match[1].length).trim();
  return original ? { gloss, original } : null;
};

export function splitSurfaceText(value, { compactDash = false } = {}) {
  const text = String(value || '').trim();
  if (!text) return { gloss: '', original: '' };
  // An ASCII hyphen with no spaces is ambiguous, so only accept the compact
  // editor format in word-study headings, not in general dictionary text.
  // An editor may keep a dash in the gloss before the appended original word.
  const split = text.match(/^(.+)\s+—\s+([\p{Script=Hebrew}\p{Script=Greek}].*)$/u) ||
    text.match(/^(.+?)(?:[^\S\r\n]*[—–][^\S\r\n]*|[^\S\r\n]+-[^\S\r\n]*|[^\S\r\n]*-[^\S\r\n]+)(.+)$/u) ||
    (compactDash && text.match(/^([\p{Lu}][\p{Script=Latin}\p{M}]+)-([\p{Ll}][\p{Script=Latin}\p{M}'’]*)$/u));
  if (split) {
    const leading = split[1].trim();
    const trailing = split[2].trim();
    const gloss = stripOriginalScript(leading);
    const script = leading.match(ORIGINAL_SCRIPT) || [];
    return { gloss, original: [...script, trailing].join(' ') };
  }
  // Editors also separate a Latin gloss from its transliteration with two or
  // more spaces, for example "Saw  ra’ah" or "Good   tob". Translate only the
  // leading gloss; the trailing transliteration is canonical.
  const spaced = text.match(/^(\S.*?)\s{2,}([A-Za-z][A-Za-z'’\- ]*)$/u);
  if (spaced) {
    const gloss = stripOriginalScript(spaced[1]);
    if (gloss && /[A-Za-z]/.test(gloss)) {
      return { gloss, original: spaced[2].trim() };
    }
  }
  return LATIN_TEXT.test(text)
    ? { gloss: text, original: '' }
    : leadingLatinGloss(text) || { gloss: '', original: text };
}

export const withSurfaceGloss = item => {
  if (!item || typeof item !== 'object' || typeof item.surfaceText !== 'string') return item;
  const { gloss, original } = splitSurfaceText(item.surfaceText);
  return { ...item, surfaceTextGloss: gloss, surfaceTextOriginal: original };
};

/** Daily entries use `word`; verse explanations use `surfaceText`. */
export const withWordStudyGloss = item => {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  const heading = typeof item.surfaceText === 'string' ? item.surfaceText : item.word;
  if (typeof heading !== 'string') return item;
  const { gloss, original } = splitSurfaceText(heading, { compactDash: true });
  return { ...item, surfaceTextGloss: gloss, surfaceTextOriginal: original };
};

export function wordStudyGlossInput(gloss, definition) {
  const context = typeof definition === 'string' ? definition.trim().replace(/\s+/g, ' ').slice(0, 180) : '';
  return context ? `Bible word (${context}): [${gloss}]` : gloss;
}

export function translatedWordStudyGloss(value, gloss, contextual) {
  if (typeof value !== 'string') return '';
  const text = contextual
    ? value.match(/[\[［【]([^[\]［］【】]+)[\]］】]\s*[.!。]?\s*$/u)?.[1]?.trim()
    : value.trim();
  return text && text.toLowerCase() !== gloss.trim().toLowerCase() ? text : '';
}

/** Compose translated reader headings without changing the stored spelling. */
export function withWordStudyDisplay(item, gloss = item?.surfaceTextGloss) {
  if (!item || typeof gloss !== 'string') return item;
  const canonical = item.canonicalSurfaceText ?? item.surfaceText ?? item.word;
  if (typeof canonical !== 'string') return item;
  const original = item.surfaceTextOriginal;
  const display = [gloss, original].filter(Boolean).join(' — ');
  return {
    ...item,
    canonicalSurfaceText: canonical,
    surfaceTextGloss: gloss,
    ...(display && { displaySurfaceText: display }),
    ...(gloss && typeof item.surfaceText === 'string' && { surfaceText: display }),
  };
}

export const withStrongsGloss = data => {
  if (!data || typeof data !== 'object') return data;
  const next = { ...data };
  if (Array.isArray(next.contextualStudies)) {
    next.contextualStudies = next.contextualStudies.map(withWordStudyGloss);
  }
  if (Array.isArray(next.verseReferences)) {
    next.verseReferences = next.verseReferences.map(withSurfaceGloss);
  } else if (typeof next.verseReferences === 'string' && next.verseReferences.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(next.verseReferences);
      if (Array.isArray(parsed)) next.verseReferences = JSON.stringify(parsed.map(withSurfaceGloss));
    } catch { /* Keep malformed legacy JSON canonical. */ }
  }
  return next;
};

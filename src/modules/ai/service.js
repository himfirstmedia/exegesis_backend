import { validVerseRange } from '../../utils/verseRange.js';
import { canonicalBook } from '../shared-study/normalization.js';
import { profile } from './profile.js';
import { candidates, summarize, words } from './sentences.js';
import { editionWording } from './wording.js';
import { analyzePassage, coverAdditions, contains } from './passage.js';
import { validateStudy } from './validation.js';
import { annotateLink } from './data/links.js';
import { adaptReference } from './references.js';
import { alignBackground } from './background.js';

export const isNkjv = version => typeof version === 'string' &&
  /^(?:NKJV?|EnglishNKJVBible|New King James Version)$/i.test(version.trim());

// Use headings from the editor's "headline\ncommentary" and "point: detail"
// formats. Preserve a complete sentence when the label alone is too vague.
function shortPoint(text, casing) {
  if (!text?.trim()) return text;
  const clean = text.trim().replace(/^\d+[.)]\s+/, '');
  const [heading] = clean.split(/\n|:\s/);
  const first = candidates(clean, '')[0]?.sentence;
  const point = words(heading) >= 4 && words(heading) <= 16 ? heading : first;
  if (!point) return text;
  const sentence = (point.match(/\b[A-Z]/g)?.length || 0) >= words(point) * 0.6
    ? point.replace(/\b[A-Z][a-z]+\b/g, (word, offset) =>
      offset && casing.has(word.toLowerCase()) && !/^(He|Him|His|Spirit|Lord|Word|God)$/.test(word)
        ? word.toLowerCase() : word)
    : point;
  return sentence.trim().replace(/([\p{L}\d])$/u, '$1.');
}

// Per-read memoization prevents repeatedly decoding a chapter for ranges or
// several references in one chapter. The translation service owns XML caching.
function passageReader(loadChapter) {
  const chapters = new Map();
  return async (version, { bookName: requestedBook, chapter, verseNumber, verseEnd }) => {
    if (!validVerseRange(verseNumber, verseEnd)) return '';
    const bookName = canonicalBook(requestedBook) || requestedBook;
    const key = `${version}:${bookName}:${chapter}`;
    if (!chapters.has(key)) {
      chapters.set(key, loadChapter(version, bookName, Number(chapter))
        .then(({ verses }) => new Map(verses.map(v => [v.verseNumber, v.text?.trim()])))
        .catch(() => null));
    }
    const verses = await chapters.get(key);
    const lines = [];
    for (let n = Number(verseNumber); n <= Number(verseEnd || verseNumber); n++) {
      const text = verses?.get(n);
      if (!text) return '';
      lines.push(Number(verseEnd) > Number(verseNumber) ? `${n}. ${text}` : text);
    }
    return lines.join('\n');
  };
}

/** Derive a read-only edition from an already hydrated, serialized study.
 * Works for any book with an eligible study and Scripture in both editions.
 * Never mutate a cached Prisma result, create new Bible text or invent IDs. */
export async function generateNkjvStudy(record, loadChapter) {
  if (!/^(BSB|Berean)$/i.test(record.bibleVersion) || !record.exegesis?.explanationText?.trim()) return null;
  const read = passageReader(loadChapter);
  const [verseText, sourceText] = await Promise.all([read('NKJV', record), read('BSB', record)]);
  if (!verseText || !sourceText) return null;
  const passage = analyzePassage(sourceText, verseText);
  const { adapt, study, explainTerm } = editionWording(sourceText, verseText);
  const casing = new Set([verseText, ...Object.values(record.exegesis), ...Object.values(record.studyMetadata || {}),
    ...(record.practicalApps || []).map(row => row.applicationText),
    'each day remembering when where every and or by through with your into over under even because before after']
    .join(' ').match(/\b[a-z]+\b/g));
  // Rank the edition-aligned explanation against the actual target verse.
  // Background author/book fields describe the whole book, not this wording.
  const prose = section => Object.fromEntries(Object.entries(section).map(([key, text]) => {
    if (!Object.hasOwn(profile, key)) return [key, text];
    const general = ['backgroundAuthor', 'backgroundBook'].includes(key);
    const aligned = general ? text : adapt(text);
    // Prefer the author's exposition over editorial comparisons of editions.
    const exposition = aligned && /\b(?:Berean Standard Bible|BSB wording|traditional NKJV wording)\b/i.test(aligned)
      ? candidates(aligned, verseText).filter(row => !/\b(?:Berean|BSB|traditional NKJV wording)\b/i.test(row.sentence))
        .map(row => row.sentence).join(' ') : aligned;
    return [key, summarize(exposition || aligned, verseText, profile[key], key === 'explanationText' ? passage : undefined)];
  }));
  const studyMetadata = prose(record.studyMetadata || {});
  // Recover a dropped first letter only when the canonical book name confirms it.
  if (studyMetadata.backgroundBook?.startsWith(`${record.bookName.slice(1)} is `)) {
    studyMetadata.backgroundBook = record.bookName[0] + studyMetadata.backgroundBook;
  }
  studyMetadata.takeaways = (record.takeaways || []).filter(text => text?.trim()).map(text => adapt(shortPoint(text, casing)));
  if (!studyMetadata.takeaways.length) {
    studyMetadata.takeaways = (record.practicalApps || []).flatMap(row => {
      const detail = row.applicationText?.trim().split('\n').slice(1).join(' ');
      const first = detail && candidates(detail, verseText)[0]?.sentence;
      return first ? [adapt(first)] : [];
    }).slice(0, 3);
  }
  const practicalApps = (record.practicalApps || []).map(row => ({
    ...row, applicationText: adapt(shortPoint(row.applicationText, casing)),
  }));
  const exegesis = prose(record.exegesis);
  if (!studyMetadata.finalThoughts?.trim()) {
    const closing = candidates(record.exegesis.explanationText, verseText).reverse()
      .find(row => !row.dependent && !exegesis.explanationText.includes(adapt(row.sentence)));
    if (closing) studyMetadata.finalThoughts = adapt(closing.sentence);
  }
  const wordStudies = await Promise.all((record.wordStudies || []).map(async row => {
    const entry = study(annotateLink(record, row));
    const first = candidates(row.customDefinition || '', '')[0]?.sentence;
    const definition = first || row.customDefinition;
    // Definitions list possible senses of a lemma, not synonyms to rewrite.
    const customDefinition = /(?:translated|rendered|the (?:word|phrase)|expression behind)\b/i.test(definition)
      ? adapt(definition) : definition;
    if (!entry.strongs) return { ...entry, customDefinition };
    const strongs = { ...entry.strongs };
    const cite = async ref => ({
      ...ref, translation: 'NKJV', verseWords: [],
      verseText: await read('NKJV', { ...ref, verseNumber: ref.verse ?? ref.verseNumber }) || null,
    });
    if (Array.isArray(strongs.verseReferences)) {
      strongs.verseReferences = await Promise.all(strongs.verseReferences.map(cite));
    }
    if (typeof strongs.crossReferences === 'string') {
      const refs = strongs.crossReferences.split(/[;,]/).flatMap(value => {
        const match = value.trim().replace(/\.$/, '').match(/^((?:[1-3]\s)?[A-Za-z ]+)\s+(\d+):(\d+)$/);
        return match ? [{ reference: match[0], bookName: match[1], chapter: Number(match[2]), verse: Number(match[3]) }] : [];
      });
      strongs.crossReferenceDetails = await Promise.all(refs.map(cite));
    }
    return { ...entry, customDefinition, strongs };
  }));
  const bruises = wordStudies.filter(row => row.strongsId === 'H7779' && row.surfaceTextGloss === 'Bruise');
  if (bruises.length === 2 && contains(verseText, 'bruise your head') && contains(verseText, 'bruise His heel')) {
    const contrast = 'The same Hebrew verb describes both blows. The serpent suffers a wound to the head, while the woman’s Seed suffers a wound to the heel.';
    for (const row of bruises) {
      if (/^strike\b/i.test(row.canonicalSurfaceText)) row.customDefinition = contrast;
    }
    if (!/same Hebrew verb/i.test(exegesis.explanationText)) {
      exegesis.explanationText += ` The repeated verb “bruise” connects the wound to the serpent’s head with the wound to the Seed’s heel.`;
    }
  }
  const evidence = passage.additions.length ? [
    record.exegesis.explanationText, record.exegesis.applicationText, record.studyMetadata?.backgroundContext,
    record.studyMetadata?.introduction, ...wordStudies.map(row => row.customDefinition),
  ].filter(Boolean).map(adapt).join(' ') : '';
  const coverage = coverAdditions(passage, exegesis.explanationText, evidence, record);
  exegesis.explanationText = coverage.paragraph;
  const term = explainTerm(exegesis.explanationText, wordStudies);
  if (term && words(exegesis.explanationText) + words(term) <= profile.explanationText.high) {
    exegesis.explanationText += ` ${term}`;
  }
  // Some legacy "application" fields contain academic commentary instead.
  if (practicalApps.length && (!exegesis.applicationText?.trim() ||
    (words(record.exegesis.applicationText) > 100 && !/\b(you|your|we|our|believers)\b/i.test(record.exegesis.applicationText)))) {
    const example = record.practicalApps.find(row => row.applicationText?.includes('\n'));
    const detail = example?.applicationText.trim().split('\n').slice(1).join(' ').trim();
    exegesis.applicationText = detail ? adapt(summarize(detail, verseText, profile.applicationText))
      : practicalApps.slice(0, 3).map(row => row.applicationText).join(' ');
  }
  if (record.bookName === 'Genesis' && Number(record.chapter) === 5 &&
      /and then he died/i.test(studyMetadata.backgroundContext || '') &&
      contains(await read('NKJV', { bookName: 'Genesis', chapter: 5, verseNumber: 5 }), 'and he died')) {
    studyMetadata.backgroundContext = studyMetadata.backgroundContext.replace(
      /["“]\s*and then he died,?["”]/gi, '“and he died” (Genesis 5:5),');
  }
  alignBackground(record, studyMetadata, passage, adapt, exegesis.explanationText);
  const crossReferences = await Promise.all((record.crossReferences || []).map(row => adaptReference(row, read)));
  const result = {
    ...record, bibleVersion: 'NKJV', verseText, exegesis, studyMetadata, practicalApps, crossReferences,
    explanation: exegesis.explanationText, application: exegesis.applicationText,
    learnMore: studyMetadata.introduction, takeaways: studyMetadata.takeaways, finalThoughts: studyMetadata.finalThoughts,
    themes: (record.themes || []).map(row => ({ ...row, themeName: adapt(row.themeName) })),
    wordStudies,
    generation: { method: 'extractive-v2', sourceVersion: record.bibleVersion },
  };
  return validateStudy(result, record, verseText, sourceText, passage, coverage.unresolved);
}

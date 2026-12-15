import { validUiText } from '../text-to-text-translation/ui-pack-data.js';
import { CANONICAL_BOOK_ORDER } from '../../constants/bible-books.js';

const canonicalBooks = new Set(CANONICAL_BOOK_ORDER);

// These chunks can occur on their own when the reader plan splits paragraphs.
export function isLiteralOverviewChunk(text) {
  if (/^[\s\d\p{P}\p{S}]+$/u.test(text)) return true;
  const citation = /^((?:[1-3] )?[A-Za-z]+(?: [A-Za-z]+)*)[ \t]+\d+:\d+(?:[–—-]\d+(?::\d+)?)*(?:[ \t]+\([A-Z0-9-]{2,12}\))?$/.exec(text);
  return citation !== null && canonicalBooks.has(citation[1]);
}

/** Derive names from the editor's people/author metadata, not arbitrary echoed prose. */
function personNames(source) {
  const names = new Set();
  const people = [...(Array.isArray(source.keyPeople) ? source.keyPeople : []), source.author];
  for (const entry of people) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(/\s+(?:and|&)\s+|\s*[,;→]\s*/)) {
      const name = part.replace(/\s*\([^)]*\)\s*$/, '').trim();
      // Deliberately exclude sentences/descriptive labels such as "The people of Israel".
      if (/^[A-Z][\p{L}'’-]*(?:\s+[A-Z][\p{L}'’-]*){0,2}$/u.test(name) && !/^(?:The|An?|All)\b/.test(name)) names.add(name);
    }
  }
  return names;
}

// Words that are genuinely identical in the target language (cognates, loan
// terms, and the app's existing French UI headings) must not fail validation.
const UNCHANGED_ALLOWED = {
  fr: new Set(['Introduction', 'Application', 'Conclusion', 'Question', 'Questions', 'Testament', 'Providence', 'Assurance']),
  de: new Set(['Testament']),
  ro: new Set(['Testament']),
  pl: new Set(['Testament']),
};

export function overviewTranslationIssue(job, value, source, language) {
  if (typeof value !== 'string' || !value.trim()) return 'EMPTY_TRANSLATION';
  if (!validUiText(job.text, value)) return 'ALTERED_PLACEHOLDERS';
  if (value.trim() !== job.text.trim()) return null;
  if (['author', 'keyPeople', 'dateWritten', 'locationWritten'].includes(job.field)) return null;
  if (UNCHANGED_ALLOWED[language]?.has(value.trim())) return null;
  // Single proper names and punctuation-only name chains can legitimately be
  // identical across languages. An English sentence mentioning a name cannot.
  const names = personNames(source);
  const parts = job.text.trim().split(/\s*(?:→|->|[,;/])\s*/);
  if (parts.length && parts.every(part => names.has(part))) return null;
  return 'UNCHANGED_SOURCE';
}

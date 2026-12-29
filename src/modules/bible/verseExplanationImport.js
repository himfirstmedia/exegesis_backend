import { canonicalBook, hasInvalidStrongsIds, parseStrongsIds, same } from '../shared-study/normalization.js';
import { CANONICAL_BOOK_ORDER } from '../../constants/bible-books.js';

const space = String.raw`[^\S\r\n]`;
const bsbName = String.raw`(?:BSB|Berean${space}+Standard${space}+Bible)`;
const bsbLabel = String.raw`(?:${bsbName}(?:${space}*[-–—]${space}*preferred${space}+wording)?)`;
const bsbSuffix = String.raw`${space}+(?:[-–—]${space}*)?(?:\(${bsbLabel}\)|${bsbLabel}(?:${space}*\(${bsbName}\))?)`;
// Cross-reference lists sometimes omit the space before "(BSB)".
const bsbSuffixLoose = String.raw`${space}*(?:\(${bsbLabel}\)|${space}${bsbLabel}(?:${space}*\(${bsbName}\))?)`;
const referenceCore = String.raw`([^\r\n]+?)[^\S\r\n]+(\d+):(\d+)(?:[^\S\r\n]*[-–—][^\S\r\n]*(\d+))?`;
const referencePattern = new RegExp(`^${referenceCore}(?:${bsbSuffix})?$`, 'i');
const explicitBsbHeading = new RegExp(`^${referenceCore}${bsbSuffix}$`, 'i');
const inlineBsbHeading = new RegExp(`^(${referenceCore}${bsbSuffix})${space}+(\\S.*)$`, 'i');
const headingReference = new RegExp(`^${referenceCore}(?=${space}|$)`, 'i');
const verseSpan = String.raw`\d+(?:${space}*[-–—]${space}*\d+)?`;
const singleChapterBook = String.raw`(?:Obadiah|Philemon|[23]${space}+John|Jude)`;
const crossPassage = String.raw`(?:(?:[123]${space}+)?[\p{L}]+(?:${space}+[\p{L}]+){0,2}${space}+\d+:|${singleChapterBook}${space}+)${verseSpan}(?:,${space}*${verseSpan})*`;
const crossReferenceSection = new RegExp(String.raw`^cross\s+references?(?:\s+\d+)?(${bsbSuffix})?$`, 'i');
const bullet = /^[*•●-]\s*/;
const numberedItem = String.raw`\d+[.)][ \t]+`;
const numberedWord = new RegExp(`^${numberedItem}`);
const numberedSection = String.raw`(?:section\s+\d+\s*[.:\-–—]?\s*)?`;
const wordStudySection = new RegExp(String.raw`^\.?\s*${numberedSection}(?:\d+\s*[.):\-–—]\s*)?(?:detailed\s+)?strong(?:['’]s)?\s+concordance\s+word(?:\s+stud(?:y|ies))?$`, 'i');
const practicalSection = new RegExp(String.raw`^${numberedSection}(?:\d+\s*[.):\-–—]?\s*)?(?:five\s+)?practical applications?(?: for today)?$`, 'i');
const numberedHeading = String.raw`(?:\d+[.):\-–—]\s*)?`;
const explanationSection = /^(?:(?:section\s+)?section\s*)?2\s*[.:\-–—]?\s*(?:explanation|explanaton|explaination|explain the verse(?: and application)?)?\s*:?$/i;
const introductionSection = new RegExp(String.raw`^${numberedHeading}(?:(?:practical|verses?)\s*introduction(?:\s+to the verses?)?|verse\s+introduce)\s*:?$`, 'i');
const backgroundSection = new RegExp(String.raw`^\.?[ \t]*${numberedHeading}(?:full\s+)?background(?:\s+on the verse,\s+book,?\s+and (?:the )?author)?\s*:?$`, 'i');
const insightsSection = new RegExp(String.raw`^${numberedHeading}(?:biblical\s+)?insights?(?:\s+and\s+cross\s+references?)?\s*:?$`, 'i');
export const referenceLabel = ({ bookName, chapter, verseNumber, verseEnd }) =>
  `${bookName} ${chapter}:${verseNumber}${verseEnd ? `–${verseEnd}` : ''}`;

export const isExplicitBsbHeading = text => explicitBsbHeading.test(text.trim().replace(bullet, ''));
export const isBsbCrossReferenceSection = text => crossReferenceSection.test(text.trim());
export const isWordStudySection = text => wordStudySection.test(text.trim());
export const isPracticalSection = text => practicalSection.test(text.trim());
export const isIntroductionSection = text => introductionSection.test(text.trim());

export function parseExplanationReference(text) {
  const match = referencePattern.exec(text.trim());
  const bookName = match && canonicalBook(match[1]);
  if (!bookName) throw new Error(`Invalid Bible reference: ${text}`);
  const chapter = Number(match[2]);
  const verseNumber = Number(match[3]);
  const verseEnd = match[4] ? Number(match[4]) : null;
  if (![chapter, verseNumber, verseEnd ?? verseNumber].every(n => Number.isSafeInteger(n) && n > 0) ||
      (verseEnd !== null && verseEnd < verseNumber)) throw new Error(`Invalid Bible reference: ${text}`);
  return { bookName, chapter, verseNumber, verseEnd };
}

// Parse the bundled BSB into book → chapter → verse text. Kept separate from
// buildVerseIndex so coverage tooling and test fixtures can reuse the parser
// without requiring a complete 66-book edition.
export function parseVerseIndex(xml) {
  const books = new Map();
  for (const [, book, contents] of xml.matchAll(/<book number="(\d+)"[^>]*>([\s\S]*?)<\/book>/g)) {
    const chapters = new Map();
    books.set(CANONICAL_BOOK_ORDER[Number(book) - 1], chapters);
    for (const [, chapter, text] of contents.matchAll(/<chapter number="(\d+)"[^>]*>([\s\S]*?)<\/chapter>/g)) {
      chapters.set(Number(chapter), new Map([...text.matchAll(/<verse number="(\d+)"[^>]*>([\s\S]*?)<\/verse>/g)]
        .map(([, number, value]) => [Number(number), value])));
    }
  }
  return books;
}

// Index the bundled BSB by actual verse number, not by chapter length (some
// editions skip numbers). Load it once per import, without a database or API.
export function buildVerseIndex(xml) {
  const books = parseVerseIndex(xml);
  if (books.size !== CANONICAL_BOOK_ORDER.length || books.has(undefined)) throw new Error('Could not read the bundled BSB verse index.');
  const isVerse = ({ bookName, chapter, verseNumber, verseEnd }) => {
    const numbers = books.get(bookName)?.get(chapter);
    return numbers?.has(verseNumber) && numbers.has(verseEnd ?? verseNumber);
  };
  isVerse.quotation = ({ bookName, chapter, verseNumber, verseEnd }) => {
    const chapterVerses = books.get(bookName)?.get(chapter);
    if (!chapterVerses) return;
    if (!verseEnd) return chapterVerses.get(verseNumber);
    return [...chapterVerses].filter(([number]) => number >= verseNumber && number <= verseEnd)
      .map(([, text]) => text).join(' ');
  };
  return isVerse;
}

function parseCrossReference(heading, referenceText, isVerse) {
  heading = heading.replace(new RegExp(`^${singleChapterBook}${space}+(?=\\d+(?![\\d:]))`, 'i'), book => `${book}1:`);
  const match = referencePattern.exec(heading);
  if (!match || canonicalBook(match[1])) return parseExplanationReference(heading);
  // Recover a missing book number only when exactly one edition quotation
  // matches the source. Otherwise the author must supply the number.
  const candidates = CANONICAL_BOOK_ORDER
    .filter(book => /^\d+ /.test(book) && book.replace(/^\d+ /, '').toLowerCase() === match[1].toLowerCase())
    .map(book => parseExplanationReference(`${book}${heading.slice(match[1].length)}`))
    .filter(passage => referenceText && passage.verseEnd === null &&
      normalizeWhitespace(isVerse.quotation?.(passage)) === normalizeWhitespace(referenceText));
  if (candidates.length === 1) return candidates[0];
  return parseExplanationReference(heading);
}

function normalizeQuote(text) {
  return normalizeWhitespace(text)?.toLowerCase().replace(/["“”]/g, '')
    .replace(/\s*[–—]\s*/g, '—').replace(/—$/, '');
}

function expandCrossReference(heading, referenceText, commentary, isVerse) {
  const [first, ...rest] = heading.split(/,\s*/);
  const passage = parseCrossReference(first, referenceText, isVerse);
  const passages = [passage, ...rest.map(part =>
    parseExplanationReference(`${passage.bookName} ${passage.chapter}:${part}`))];
  if (!passages.every(isVerse)) throw new Error(`Cross reference does not exist in BSB: ${heading}.`);
  if (!rest.length) return [{ ...passage, referenceText, commentary }];

  // Store separate passages without including the intervening verses. Split
  // the supplied quotation only where it matches the cited BSB verses.
  let remaining = referenceText;
  return passages.map(part => {
    const expected = normalizeQuote(isVerse.quotation?.(part));
    const end = [...remaining.matchAll(/\s+|$/g)].find(match =>
      expected && normalizeQuote(remaining.slice(0, match.index)) === expected)?.index;
    if (end === undefined) throw new Error(`Could not split cross-reference quotation: ${heading}.`);
    const quotation = remaining.slice(0, end);
    remaining = remaining.slice(end).trimStart();
    if (part === passages.at(-1) && remaining) throw new Error(`Could not split cross-reference quotation: ${heading}.`);
    return { ...part, referenceText: quotation, commentary };
  });
}

function clean(text) {
  return text.replace(/[\u200B\uFEFF]/g, '').split(/\r?\n/).map(line => line.trim()).filter(line => !/^[_─━]{3,}$/.test(line))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function labeledItems(text, pattern, parse, label) {
  const matches = [...text.matchAll(pattern)];
  if (!matches.length || text.slice(0, matches[0].index).trim()) throw new Error(`Expected ${label}.`);
  return matches.map((match, i) => {
    const body = clean(text.slice(match.index + match[0].length, matches[i + 1]?.index));
    if (!body) throw new Error(`Missing text for ${label} item ${i + 1}.`);
    return parse(match, body, i);
  });
}

function parseList(text, label) {
  const markedHeading = /^(?:\d+[.)]|[*•●-])[ \t]+(\S[^\n]*)$/gm;
  const titleCaseHeading = /^(\p{Lu}[\p{L}’'-]*(?:[ \t]+(?:\p{Lu}[\p{L}’'-]*|a|an|and|as|at|by|for|from|in|of|on|or|the|to|with))+)$/gmu;
  // Bullets and numbers mark boundaries without constraining the count or order.
  const pattern = text.search(markedHeading) !== -1 ? markedHeading : titleCaseHeading;
  const matches = [...text.matchAll(pattern)];
  if (!matches.length || text.slice(0, matches[0].index).trim()) throw new Error(`Expected ${label}.`);
  return matches.map((match, i) => {
    const [full, rawTitle] = match;
    const continuation = clean(text.slice(match.index + full.length, matches[i + 1]?.index));
    // A numbered line may carry "Title: body" inline or leave the body below.
    const inline = /^([^:\n]+?):[ \t]+(\S.*)$/.exec(rawTitle);
    const title = (inline?.[1] ?? rawTitle).trim();
    const body = clean([inline?.[2], continuation].filter(Boolean).join('\n'));
    if (!body) throw new Error(`Missing text for ${label} item ${i + 1}.`);
    return `${title}\n\n${body}`;
  });
}

const strongIdList = String.raw`[HG]\d+[a-z]?(?:\s*(?:[/+,;&]|\band\b)\s*[HG]\d+[a-z]?)*`;
const idThenName = new RegExp(String.raw`^(?:strong['’]s\s+)?(${strongIdList})\s*[-–—]\s*(.+)$`, 'i');
const surfaceIdName = new RegExp(String.raw`^(.+?)\s+[-–—]\s+(${strongIdList})(?:\s+[-–—]\s+|\s*:\s*|\s*,(?!\s*[HG]\d)\s*)(.+)$`, 'i');
const nameThenId = new RegExp(String.raw`^(.+?)\s+[-–—]\s*(.+?)\s+(?:[-–—]\s+)?\(?strong['’]s\s+(?:/\s*)?(${strongIdList})\)?$`, 'i');
const strongsLabel = String.raw`(?:related\s+to\s+|see\s+|cf\.?\s+)?strong['’]s`;
const strongsReference = String.raw`${strongsLabel}\s+(.+)$`;
const originalLanguageHeading = new RegExp(String.raw`^(Hebrew|Greek):\s*(.+),\s*${strongsReference}`, 'i');
const originalNameHeading = new RegExp(String.raw`^(.+?)\s*[-–—]\s*(.+?)\s*,\s*${strongsReference}`, 'i');
const annotatedName = new RegExp(String.raw`^(.+?)\s+\(strong['’]s\s+(${strongIdList})\)$`, 'i');
const surfaceIdParenthetical = new RegExp(String.raw`^(.+?)\s+[-–—]\s+(${strongIdList})\s*\((.+)\):?$`, 'i');
const originalLanguageParenthetical = new RegExp(String.raw`^(.+?)\s+[-–—]\s*(Hebrew|Greek):\s*(.+?)\s*\(${strongsLabel}\s+(${strongIdList})\)(?:\s*(?::|[-–—])\s*(.*))?$`, 'i');
// A comma note or a labeled definition may follow the Strong's ID on the same line.
const originalLanguageNote = new RegExp(String.raw`^(.+?)\s+[-–—]\s*(Hebrew|Greek):\s*(.+?)\s*\(([^()]+)\)\s*[-–—]\s*${strongsLabel}\s+(${strongIdList})(?:\s*,\s*(.+)|\s+(Meaning:\s*\S.*))$`, 'i');
const originalLanguageInline = new RegExp(String.raw`^(.+?)\s+[-–—]\s*(?:(Hebrew|Greek)\s*:\s*)?(.+?)\s*\(([^()]+)\)\s*,\s*${strongsLabel}\s+(${strongIdList})(?:\s*:\s*(.*))?$`, 'i');
const commaWordDefinition = new RegExp(String.raw`^(.+?)\s+[-–—]\s*,?\s*([^:]+?)(?:,\s*|\s+)${strongsLabel}\s+(${strongIdList})\s*:\s*(\S.*)$`, 'i');
const surfaceTransliterationId = new RegExp(String.raw`^([^-–—]+?)(?:\s*[-–—]\s*|\s+)\(?${strongsLabel}\s+(${strongIdList})\)?\s*=?\s*$`, 'i');
const transliterationThenId = new RegExp(String.raw`^([^,]+?)\s+[-–—]\s+${strongsLabel}\s+(${strongIdList})$`, 'i');
const contextualNote = /^(.+?)\s+[-–—]\s+((?:though\s+)?not represented by a single (?:Hebrew|Greek) word\b.*)$/i;
const strongId = /\b[HG]\d+[a-z]?\b/i;
// Exports occasionally keep partial Markdown emphasis around headings, such as
// "yashab**, Strong's H3427):**". It is formatting, not part of the content.
const markdownEmphasis = /\*\*|__/g;

function splitSurfaceAndTransliteration(text) {
  const original = /^(.+?)\s*\((Hebrew|Greek):\s*(.+?)\s*\(([^()]+)\)\s*$/i.exec(text);
  if (original) return [original[1], original[3], `${original[2]}: ${original[4]}`];
  const labelled = /^(.+?)\s*\(\s*(?:Hebrew|Greek):\s*(.+?)\)?$/i.exec(text);
  if (labelled) return [labelled[1], labelled[2]];
  const slash = /^(.+?)\s+\/\s+(\S+)$/.exec(text);
  if (slash) return [slash[1], slash[2]];
  const parts = text.trim().split(/\s{2,}/);
  if (parts.length > 1) return [parts.slice(0, -1).join(' '), parts.at(-1)];
  const colon = /^(.+?):\s*(.+)$/.exec(text);
  if (colon) return [colon[1], colon[2]];
  const index = text.trim().lastIndexOf(' ');
  if (index > 0) return [text.slice(0, index), text.slice(index + 1)];
  return [text, ''];
}

function wordHeading(title) {
  const trimmed = title.trim();
  const name = trimmed.replace(bullet, '').replace(numberedWord, '').replace(markdownEmphasis, '');
  if (bullet.test(trimmed) || numberedWord.test(trimmed)) {
    const note = contextualNote.exec(name);
    if (note) return [note[1], null, '', undefined, note[2]];
  }
  const originalParenthetical = originalLanguageParenthetical.exec(name);
  if (originalParenthetical) {
    const [, surface, , transliteration, ids, inline] = originalParenthetical;
    return [surface, ids, transliteration.trim(), undefined, inline?.trim()];
  }
  const originalNote = originalLanguageNote.exec(name);
  if (originalNote) {
    const [, surface, language, transliteration, original, ids, note, meaning] = originalNote;
    return [surface, ids, transliteration.trim(), `${language}: ${original.trim()}`, (note ?? meaning).trim()];
  }
  const components = name.split(/(?<=\))\s*(\/|\band\b)\s*/i);
  if (components.length > 1) {
    const first = /^(.+?)\s+[-–—]\s+(.+)$/.exec(components[0]);
    if (first) {
      const words = [first[2], ...components.slice(2).filter((_, index) => index % 2 === 0)]
        .map(part => annotatedName.exec(part));
      if (words[0]) {
        if (!words.every(Boolean)) return null;
        const names = words.map((word, index) =>
          index === 0 ? word[1] : ` ${components[index * 2 - 1].toLowerCase()} ${word[1]}`).join('');
        return [first[1], words.map(word => word[2]).join(', '), names];
      }
    }
  }
  const middleId = surfaceIdName.exec(name);
  if (middleId) {
    const [, surface, ids, tail] = middleId;
    const inline = /^([^:]+):[ \t]*(meaning|definition|context|explanation|biblical significance|contextual meaning|spiritual insight):[ \t]*(.*)$/i.exec(tail);
    if (!inline) return [surface, ids, tail];
    const [, transliteration, label, definition] = inline;
    return [surface, ids, transliteration, undefined, `${label}: ${definition}`];
  }
  const parenthesizedId = surfaceIdParenthetical.exec(name);
  if (parenthesizedId) {
    const [, surface, ids, metadata] = parenthesizedId;
    const note = /^([^,]+),\s*(.+)$/.exec(metadata);
    return note ? [surface, ids, note[1].trim(), undefined, note[2].trim()] : [surface, ids, metadata.trim()];
  }
  const parenthesized = /^(.+?)\s*\((.+)\):?$/.exec(name);
  if (parenthesized) {
    const [, surface, metadata] = parenthesized;
    const standard = idThenName.exec(metadata);
    if (standard) return [surface, standard[1], standard[2]];
    const language = originalLanguageHeading.exec(metadata);
    if (language) {
      const [, label, originalAndName, ids] = language;
      const parts = /^(.*?)\s*(?:,\s*|\s+[-–—]\s+)([^,]+)$/.exec(originalAndName);
      if (parts?.[1].trim() && parts[2].trim()) return [surface, ids, parts[2], `${label}: ${parts[1].trim()}`];
    }
    const originalName = originalNameHeading.exec(metadata);
    if (originalName) {
      const [, original, transliteration, ids] = originalName;
      const script = /[\u0590-\u05FF]/.test(original) ? 'Hebrew'
        : /[\u0370-\u03FF]/.test(original) ? 'Greek' : null;
      return [surface, ids, transliteration, script ? `${script}: ${original}` : original];
    }
    // Some studies explain a concept from an original-language word without
    // tying it to a Strong's number, for example
    // "(יָרֵא – yare, concept connected with reverence)".
    const originalConcept = /^(.+?)\s*(?:[-–—]\s*|,\s*)([^,]+?)(?:,\s*(.+))?$/.exec(metadata);
    if (originalConcept) {
      const [, original, transliteration, note] = originalConcept;
      const script = /[\u0590-\u05FF]/.test(original) ? 'Hebrew'
        : /[\u0370-\u03FF]/.test(original) ? 'Greek' : null;
      if (script) return [surface, null, transliteration.trim(), `${script}: ${original.trim()}`,
        note ? `${note.trim()}\n` : undefined];
    }
    const plain = transliterationThenId.exec(metadata);
    if (plain) return [surface.replace(/\s*[-–—]\s*$/, ''), plain[2], plain[1]];
  }
  const inlineOriginal = originalLanguageInline.exec(name);
  if (inlineOriginal) {
    const [, surface, language, transliteration, original, ids, inline] = inlineOriginal;
    const script = language ?? (/[\u0590-\u05FF]/.test(original) ? 'Hebrew'
      : /[\u0370-\u03FF]/.test(original) ? 'Greek' : null);
    return [surface, ids, transliteration.trim(), script ? `${script}: ${original.trim()}` : original.trim(),
      inline?.trim()];
  }
  const commaDefinition = commaWordDefinition.exec(name);
  if (commaDefinition) {
    const [, surface, spelling, ids, definition] = commaDefinition;
    const [first, ...rest] = spelling.split(',');
    if (rest.length && /[\p{Script=Hebrew}\p{Script=Greek}]/u.test(first)) {
      return [surface, ids, rest.join(',').trim(), first.trim(), definition];
    }
    return [surface, ids, spelling.trim(), undefined, definition];
  }
  const surfaceTransliteration = surfaceTransliterationId.exec(name);
  if (surfaceTransliteration) {
    const [, before, ids] = surfaceTransliteration;
    const [surface, transliteration, original] = splitSurfaceAndTransliteration(before);
    return [surface.trim(), ids, transliteration.trim(), original];
  }
  const separated = nameThenId.exec(name);
  if (separated) return [separated[1], separated[3], separated[2].replace(/,$/, '')];
  // Concept-only studies may have a plain heading with no original-language
  // word or Strong's number, for example "* Short / Scant Measure:".
  const concept = /^(.+?):$/.exec(name);
  if (concept) return [concept[1].trim(), null, ''];
  return null;
}

function parseWordStudies(text) {
  // Only exact heading formats are boundaries. Parenthesized IDs also appear
  // in prose; malformed list entries or explicit language labels still fail.
  const matches = [];
  for (const match of text.matchAll(/^.+$/gm)) {
    const line = match[0];
    const heading = wordHeading(line);
    if (heading) {
      matches.push({ match, heading });
      continue;
    }
    // A summary note can be bulleted inside the word-study list. It is prose,
    // not a malformed heading, and stays attached to the preceding word.
    if (/^[*•●-]\s*(?:word\s+study\s+)?insights?\s*:/i.test(line.trim())) continue;
    const trimmedLine = line.trim();
    const bulleted = /^[*•●]\s+\S/.test(trimmedLine);
    const labelledProse = bulleted && /^[*•●-]\s*[^:]+:\s*\S/.test(trimmedLine);
    const numbered = numberedWord.test(trimmedLine);
    if (strongId.test(line)) {
      if ((bulleted && !labelledProse) || numbered || /\((?:Hebrew|Greek):[^()]+\)$/i.test(line)) {
        throw new Error(`Unrecognized Strong’s heading: ${line}`);
      }
    } else if ((bulleted && !labelledProse) || (numbered && /\bstrong['’]s\b/i.test(line))) {
      throw new Error(`A Strong’s heading is missing its ID: ${line}`);
    }
  }
  const preamble = text.slice(0, matches[0]?.match.index ?? 0).trim();
  if (!matches.length) throw new Error('Expected Strong’s word studies.');
  return matches.map(({ match, heading: [surface, ids, transliteration, original, inline] }, sortOrder) => {
    const strongsIds = ids === null ? [] : parseStrongsIds(ids);
    const continuation = text.slice(match.index + match[0].length, matches[sortOrder + 1]?.match.index);
    const body = clean(`${sortOrder === 0 && preamble ? `${preamble}\n\n` : ''}${inline ?? ''}${continuation}`);
    if ((ids !== null && (!strongsIds.length || hasInvalidStrongsIds(ids))) || !body) throw new Error(`Incomplete word study: ${surface}.`);
    const label = surface.trim();
    const name = transliteration.trim();
    return {
      surfaceText: `${label.charAt(0).toUpperCase()}${label.slice(1)}${name ? ` - ${name}` : ''}`,
      strongsId: strongsIds.length ? strongsIds.join('/') : null,
      customDefinition: [original, /^Meaning:/i.test(body) ? name : null, body].filter(Boolean).join('\n'),
      sortOrder,
    };
  });
}

function parseEntry(reference, lines, isVerse) {
  // Match headings on separate lines so words like "Application" within the
  // explanation are never mistaken for a field boundary.
  const headings = [
    ['explanation', explanationSection],
    ['application', /^application(?:\s*:\s*(.*))?$/i],
    ['learnMore', /^(?:section\s*)?3\s*[.:\-–—]?\s*(?:3\.\s*)?learn more$/i],
    ['introduction', introductionSection],
    ['background', backgroundSection],
    ['backgroundAuthor', /^(?:[*•●-]\s*author\s+(?=[^:;\s])|(?:[*•●-]\s*)?(?:author(?:\s*[:;]|$)|autho[:;]r(?=\s|[:;]|$)(?:\s*[:;])?))\s*(.*)$/i],
    ['backgroundBook', /^(?:[*•●-]\s*book\s+(?=[^:;\s])|(?:[*•●-]\s*)?book(?:\s*[:;]|$))\s*(.*)$/i],
    ['backgroundContext', /^(?:[*•●-]\s*context\s+(?=[^:;\s])|(?:[*•●-]\s*)?context(?:\s*[:;]|$))\s*(.*)$/i],
    ['words', wordStudySection],
    ['practical', practicalSection],
    ['insights', insightsSection],
    ['themes', /^key themes?$/i],
    ['crossReferences', crossReferenceSection],
    ['finalThoughts', /^\.?[ \t]*(?:final )?thoughts?$/i],
    ['takeaways', /^(?:\d+[.)]?\s*)?takeaways?$/i],
  ];
  let previous = 0;
  let implicitWords = false;
  const missingSections = [];
  const positions = headings.map(([key, pattern]) => {
    let index = lines.findIndex((line, i) => i > previous && pattern.test(line.trim()));
    if (key === 'words' && index === -1) {
      const start = lines.findIndex((line, i) => i > previous && wordHeading(line));
      if (start !== -1) {
        implicitWords = true;
        index = start;
      }
    }
    if (key === 'themes') {
      const crossIndex = lines.findIndex((line, i) => i > previous && crossReferenceSection.test(line));
      if (crossIndex !== -1 && (index === -1 || index > crossIndex)) return null;
    }
    if (index === -1) {
      // An entry may end with Final Thoughts. A present Takeaways heading
      // still needs to appear after it.
      const omittedTakeaways = key === 'takeaways' && !lines.some(line => pattern.test(line.trim()));
      if (key !== 'crossReferences' && !omittedTakeaways) missingSections.push(key);
      return null;
    }
    previous = index;
    return index;
  });
  if (missingSections.length) {
    const label = missingSections.length === 1 ? 'section' : 'sections';
    throw new Error(`Missing or out-of-order ${label}: ${missingSections.join(', ')}.`);
  }
  const fields = Object.fromEntries(headings.map(([key, pattern], i) => {
    if (positions[i] === null) return [key, ''];
    const inline = key === 'practical' || key === 'crossReferences' ? undefined : pattern.exec(lines[positions[i]].trim())?.[1];
    const end = positions.slice(i + 1).find(position => position !== null);
    const start = positions[i] + (key === 'words' && implicitWords ? 0 : 1);
    return [key, clean([inline, ...lines.slice(start, end)].join('\n'))];
  }));
  const sourceVerseText = clean(lines.slice(1, positions[0]).join('\n'));
  const fieldErrors = sourceVerseText ? [] : ['Missing the verse quotation.'];
  for (const key of ['application', 'introduction', 'backgroundAuthor', 'backgroundBook', 'backgroundContext', 'finalThoughts']) {
    if (!fields[key]) fieldErrors.push(`Empty section: ${key}.`);
  }
  if (fields.explanation.length < 20) fieldErrors.push('Explanation must contain at least 20 characters.');
  if (fieldErrors.length) throw new Error(fieldErrors.join(' '));
  const wordStudies = parseWordStudies(fields.words);
  const practicalApps = parseList(fields.practical, 'practical applications')
    .map((applicationText, sortOrder) => ({ applicationText, sortOrder }));
  const themeText = positions[11] === null ? fields.insights : fields.themes;
  const themeItems = positions[11] === null && !bullet.test(themeText)
    ? themeText.split(/\n\n+/) : themeText.split('\n');
  const themes = themeItems.filter(Boolean).map((theme, sortOrder) => ({
    themeName: theme.replace(bullet, '').trim(), sortOrder,
  }));
  if (positions[11] !== null && (!themes.length || themes.some(t => !t.themeName))) {
    throw new Error('Add at least one key theme.');
  }
  const inheritedEdition = positions[12] !== null && Boolean(crossReferenceSection.exec(lines[positions[12]].trim())?.[1]);
  // An unlabeled cross reference inherits the explicitly declared study edition.
  // A list marker ("2. ") is separate from a numbered book name ("2 Samuel").
  const crossHeading = new RegExp(`^(?:[.*•●-][ \\t]*|${numberedItem})?\\*{0,2}(${crossPassage})(?:(${bsbSuffixLoose})(?:[ \\t]+(?![-–—*])([^\\r\\n]+))?)?(?:[ \\t]*\\*{0,2})?(?:[ \\t]+[-–—](?:[ \\t]*\\*{0,2}[^\\r\\n]+)?)?$`, 'gimu');
  const crossReferences = positions[12] === null || !fields.crossReferences.trim() ? [] : labeledItems(fields.crossReferences, crossHeading,
    ([, heading, edition, inlineQuote], body) => {
      if (inlineQuote) body = `${inlineQuote.trim()}\n${body}`;
      const label = `${heading}${edition ?? ''}`;
      const stripEdition = text => text.replace(/^(?:BSB|Berean Standard Bible):[ \t]*/i, '').trim();
      // The commentary label may itself be a bullet ("* Explanation:") or
      // carry leftover Markdown emphasis ("**Explanation:**").
      const boundary = /^(?:(?:[*•●-][ \t]*|\d+[.)][ \t]*)?\*{0,2}(?:Insight|Explanation)\s*:\*{0,2}[ \t]*|(?:[*•●-][ \t]*)?:[ \t]*$)/mi.exec(body);
      const declaresEdition = inheritedEdition || Boolean(edition);
      let referenceText = '';
      let commentary = body;
      if (boundary) {
        referenceText = stripEdition(body.slice(0, boundary.index));
        commentary = body.slice(boundary.index + boundary[0].length).trim();
        if (!referenceText || !commentary) throw new Error(`Incomplete cross reference: ${heading}.`);
      } else if (!declaresEdition) {
        // Some text exports glue the end of the quotation to the first word
        // of commentary. Split only when there is one clear joined boundary.
        const joins = [...body.matchAll(/[.!?][”’"')\]]*(?=\p{Lu}\p{Ll})/gu)];
        if (joins.length === 1) {
          const offset = joins[0].index + joins[0][0].length;
          referenceText = stripEdition(body.slice(0, offset));
          commentary = body.slice(offset).trim();
        }
      } else {
        // Some Docs use a complete quotation line followed by a commentary
        // line. A bare colon (occasionally exported as ":n", ":m" or ":.")
        // may mark the commentary in place of "Insight:".
        const [firstLine] = body.split(/\n+/);
        const passage = parseCrossReference(heading.split(',')[0], stripEdition(firstLine), isVerse);
        if (!isVerse(passage)) throw new Error(`Cross reference does not exist in BSB: ${label}.`);
        const sourceQuote = heading.includes(',') ? undefined : normalizeQuote(isVerse.quotation?.(passage));
        const wrappedQuoteOnly = sourceQuote && normalizeQuote(stripEdition(body)) === sourceQuote;
        const lines = body.split(/\n+/);
        const wrappedQuote = lines.slice(0, -1).join('\n');
        const [quote, note, ...extra] = lines.length > 2 && sourceQuote &&
          normalizeQuote(stripEdition(wrappedQuote)) === sourceQuote
          ? [wrappedQuote, lines.at(-1)] : lines;
        // A matching BSB quotation marks a clear boundary even if it ends
        // without punctuation. Exports can omit quotation marks or vary dash spacing.
        const completeQuote = sourceQuote && normalizeQuote(stripEdition(quote)) === sourceQuote;
        const insight = note?.replace(bullet, '').replace(/^:(?:[mn.](?=\s))?\s*/i, '').trim();
        // An unlabeled insight may start by naming the passage it explains.
        const citation = insight && headingReference.exec(insight);
        const startsWithPassage = citation && canonicalBook(citation[1]) === passage.bookName &&
          Number(citation[2]) === passage.chapter && Number(citation[3]) === passage.verseNumber &&
          (!citation[4] || Number(citation[4]) === passage.verseEnd);
        // A quotation that ends with an em/en dash is a clear boundary even
        // when the document's wording differs slightly from the bundled BSB
        // (for example "the land you are entering" vs "the land that you are
        // entering"). The following line is then the unlabeled commentary.
        const quoteEndsClearly = /[.!?,;:—–][”’"')\]]*$/.test(quote);
        if (!insight || wrappedQuoteOnly || extra.length || (!startsWithPassage && !/^\p{L}/u.test(insight)) ||
            (!completeQuote && !note.startsWith(':') && !quoteEndsClearly)) {
          throw new Error(`Missing cross-reference insight: ${label}.`);
        }
        referenceText = stripEdition(quote);
        commentary = insight;
      }
      return expandCrossReference(heading, referenceText, commentary, isVerse);
    }, 'BSB cross references').flat().map((reference, sortOrder) => ({ ...reference, sortOrder }));
  const takeaways = positions[14] === null ? [] : parseList(fields.takeaways, 'takeaways');
  return {
    ...reference, bibleVersion: 'BSB', createOnly: true, sourceVerseText,
    exegesis: { explanationText: fields.explanation, applicationText: fields.application },
    studyMetadata: { introduction: fields.introduction, backgroundAuthor: fields.backgroundAuthor,
      backgroundBook: fields.backgroundBook, backgroundContext: fields.backgroundContext, finalThoughts: fields.finalThoughts, takeaways },
    wordStudies, practicalApps, themes, crossReferences,
  };
}

function normalizeWhitespace(value) {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (Array.isArray(value)) return value.map(normalizeWhitespace);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalizeWhitespace(item)]));
  }
  return value;
}

function parseDocumentRange(range, source, headings) {
  const match = referencePattern.exec(range.trim());
  if (!match || canonicalBook(match[1])) return parseExplanationReference(range);

  const bookName = match[1].trim().toLowerCase();
  const candidates = CANONICAL_BOOK_ORDER.filter(book => book.toLowerCase().replace(/^\d+ /, '') === bookName);
  if (!candidates.length) return parseExplanationReference(range);

  // Infer a missing book number only from the document's verse headings.
  const books = new Set();
  for (const [index, heading] of headings.entries()) {
    const block = source.slice(heading.index + heading[0].length, headings[index + 1]?.index);
    const [firstLine] = clean(block).split('\n', 1);
    const reference = explicitBsbHeading.exec(firstLine.replace(bullet, ''));
    const book = reference && canonicalBook(reference[1]);
    if (candidates.includes(book)) books.add(book);
  }
  if (books.size === 1) {
    const [book] = books;
    return parseExplanationReference(`${book}${match[0].slice(match[1].length)}`);
  }
  if (books.size > 1) {
    throw new Error(`Ambiguous Bible reference: ${range}. Specify ${[...books].join(' or ')}.`);
  }
  return parseExplanationReference(range);
}

export function parseExplanationDocument(text, { isVerse, range, onWarning, skipMissing = false } = {}) {
  if (typeof isVerse !== 'function') throw new Error('BSB verse validation is required.');
  // A missing "Section 1" heading can leave "Section 2 –Explanation" directly
  // above the verse quotation. Treat that mislabeled line as the verse block
  // start; the real explanation heading follows the quotation.
  const source = text.replace(/[\u200B\uFEFF]/g, '').replace(
    /^[ \t]*section[ \t]*2[ \t]*[-–—][ \t]*explanation[ \t]*\r?\n(?=[ \t]*[^\r\n]+[ \t]+\(?BSB\)?[ \t]*\r?$)/gmi,
    'Section 1 – Mention the Verse\n',
  );
  const headings = [...source.matchAll(/^[ \t]*(?:section[ \t]*1[ \t]*[.:\-–—]?[ \t]*)?mention the verse[ \t]*\r?$/gmi)];
  const selected = range ? parseDocumentRange(range, source, headings) : null;
  if (selected && !isVerse(selected)) throw new Error(`${referenceLabel(selected)} does not exist in BSB.`);
  if (!headings.length) throw new Error('No “Section 1. Mention the Verse” headings found.');
  const entries = [];
  let firstError;
  const repeated = [];
  const covered = new Set();
  const missingVerses = [];
  const seen = new Map();
  let previousIndex = 0;
  let sectionLine = 1;
  for (const [index, heading] of headings.entries()) {
    sectionLine += (source.slice(previousIndex, heading.index).match(/\n/g) ?? []).length;
    previousIndex = heading.index;
    const block = source.slice(heading.index + heading[0].length, headings[index + 1]?.index);
    const lines = clean(block).split('\n');
    let label;
    try {
      const headingText = lines[0].replace(bullet, '');
      const explicitEdition = isExplicitBsbHeading(headingText);
      const inlineHeading = explicitEdition ? null : inlineBsbHeading.exec(headingText);
      const referenceText = inlineHeading ? inlineHeading[1] : explicitEdition ? headingText : headingReference.exec(headingText)?.[0];
      const headingError = `Expected a BSB verse heading ending in BSB, (BSB), or Berean Standard Bible, got: ${lines[0] || '(empty)'}`;
      if (!referenceText) throw new Error(headingError);
      const reference = parseExplanationReference(referenceText);
      if (selected && (reference.bookName !== selected.bookName || reference.chapter !== selected.chapter ||
        reference.verseNumber < selected.verseNumber || (reference.verseEnd ?? reference.verseNumber) > (selected.verseEnd ?? selected.verseNumber))) continue;
      label = referenceLabel(reference);
      if (!isVerse(reference)) {
        firstError ??= `${label} does not exist in BSB.`;
        continue;
      }
      if (selected) {
        for (let number = reference.verseNumber; number <= (reference.verseEnd ?? reference.verseNumber); number++) covered.add(number);
      }
      if (!explicitEdition && !inlineHeading) throw new Error(headingError);
      if (inlineHeading) lines.splice(1, 0, inlineHeading[inlineHeading.length - 1].trim());
      // After the first validation error, only keep scanning verse headings
      // so the range check can still report every absent explanation.
      if (firstError) continue;
      const key = `${reference.bookName}:${reference.chapter}:${reference.verseNumber}`;
      const entry = parseEntry(reference, lines, isVerse);
      const prior = seen.get(key);
      if (prior) {
        if (!same(normalizeWhitespace(prior.entry), normalizeWhitespace(entry))) {
          firstError = `Conflicting duplicate explanation starting at ${label} (sections at source lines ${prior.sectionLine} and ${sectionLine}). Correct the document or select a range that excludes this verse.`;
        } else {
          repeated.push(label);
        }
        continue;
      }
      seen.set(key, { entry, sectionLine });
      entries.push(entry);
    } catch (error) {
      firstError ??= label ? `${label}: ${error.message}` : `Source line ${sectionLine}: ${error.message}`;
    }
  }
  if (selected) {
    for (let number = selected.verseNumber; number <= (selected.verseEnd ?? selected.verseNumber); number++) {
      if (isVerse({ ...selected, verseNumber: number, verseEnd: null }) && !covered.has(number)) {
        const label = referenceLabel({ ...selected, verseNumber: number, verseEnd: null });
        if (!skipMissing) missingVerses.push(label);
        else onWarning?.(`Skipping ${label}: no explanation in the source document.`);
      }
    }
  }
  if (missingVerses.length) {
    throw new Error(`The document is missing ${missingVerses.join(', ')}. Add the source content or use --skip-missing to omit absent verses.`);
  }
  if (firstError) throw new Error(firstError);
  if (!entries.length) throw new Error('No matching explanations found.');
  for (const label of repeated) onWarning?.(`Ignored a repeated copy of ${label}; extracted content matches apart from spacing.`);
  return entries;
}

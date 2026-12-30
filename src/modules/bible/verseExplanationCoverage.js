// Verse-explanation coverage measured against the bundled BSB edition.
//
// Completion is decided by exact verse membership, never by the highest verse
// or chapter number present. Explanations are sometimes imported out of order
// or chapter by chapter, so a record for verse 16 says nothing about whether
// verse 15 exists. These helpers compare the full expected verse set with the
// stored references and expose the remaining gaps.

import { canonicalBook } from '../shared-study/normalization.js';
import { parseVerseIndex } from './verseExplanationImport.js';

/** Expected BSB verses: Map<bookName, Map<chapter, Set<verseNumber>>>. */
export function buildExpectedVerseSets(xml) {
  const expected = new Map();
  for (const [bookName, chapters] of parseVerseIndex(xml)) {
    const chapterSets = new Map();
    for (const [chapter, verses] of chapters) {
      chapterSets.set(chapter, new Set(verses.keys()));
    }
    expected.set(bookName, chapterSets);
  }
  return expected;
}

/**
 * Stored explanations as verse sets: Map<bookName, Map<chapter, Set<verse>>>.
 * `verseEnd` ranges are expanded so one record can cover several BSB verses.
 * Rows whose book cannot be canonicalized are reported instead of dropped
 * silently.
 */
export function collectCoveredVerseSets(rows) {
  const covered = new Map();
  const contributors = new Map();
  const unknownBooks = new Set();
  for (const row of rows) {
    const bookName = canonicalBook(row.bookName);
    if (!bookName) {
      unknownBooks.add(row.bookName);
      continue;
    }
    const chapter = Number(row.chapter);
    const start = Number(row.verseNumber);
    const end = row.verseEnd == null ? start : Number(row.verseEnd);
    if (!Number.isSafeInteger(chapter) || !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) || end < start) continue;

    let chapters = covered.get(bookName);
    if (!chapters) {
      chapters = new Map();
      covered.set(bookName, chapters);
    }
    let verses = chapters.get(chapter);
    if (!verses) {
      verses = new Set();
      chapters.set(chapter, verses);
    }
    const key = `${bookName}|${chapter}`;
    if (!contributors.has(key)) contributors.set(key, new Map());
    const creators = contributors.get(key);
    const id = row.createdBy || null;
    if (!creators.has(id)) creators.set(id, new Set());
    const added = creators.get(id);
    for (let verse = start; verse <= end; verse += 1) {
      verses.add(verse);
      added.add(verse);
    }
  }
  return { covered, unknownBooks, contributors };
}

/** "3–5, 9" for [3, 4, 5, 9]; "" when the list is empty. */
export function formatVerseRanges(verses) {
  const sorted = [...new Set(verses)].sort((a, b) => a - b);
  const parts = [];
  for (let index = 0; index < sorted.length; index += 1) {
    const start = sorted[index];
    let end = start;
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      end = sorted[index + 1];
      index += 1;
    }
    parts.push(start === end ? String(start) : `${start}–${end}`);
  }
  return parts.join(', ');
}

/**
 * Compare expected and stored verse sets. Totals and per-chapter gaps come
 * only from set membership; `books` limits the report without changing what
 * "complete" means.
 */
export function auditStoredVerseRows(rows, expected) {
  const unexpected = new Map();
  const invalidRows = [];
  const addUnexpected = (bookName, chapter, verse) => {
    const key = `${bookName}|${chapter}`;
    if (!unexpected.has(key)) unexpected.set(key, { bookName, chapter, verses: new Set() });
    unexpected.get(key).verses.add(verse);
  };

  for (const row of rows) {
    const bookName = canonicalBook(row.bookName);
    const chapter = Number(row.chapter);
    const start = Number(row.verseNumber);
    const end = row.verseEnd == null ? start : Number(row.verseEnd);
    if (!bookName || !Number.isSafeInteger(chapter) || chapter < 1 ||
        !Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) {
      invalidRows.push({
        bookName: row.bookName,
        chapter: row.chapter == null ? null : String(row.chapter),
        verseNumber: row.verseNumber == null ? null : String(row.verseNumber),
        verseEnd: row.verseEnd == null ? null : String(row.verseEnd),
      });
      continue;
    }
    const expectedVerses = expected.get(bookName)?.get(chapter);
    for (let verse = start; verse <= end; verse += 1) {
      if (!expectedVerses?.has(verse)) addUnexpected(bookName, chapter, verse);
    }
  }

  return {
    unexpected: [...unexpected.values()].map(item => ({ ...item, verses: [...item.verses].sort((a, b) => a - b) })),
    invalidRows,
  };
}

function byContribution(a, b) {
  return b.count - a.count || a.name.localeCompare(b.name) || String(a.id).localeCompare(String(b.id));
}

export function summarizeCoverage(expected, covered, { books, contributors, users = new Map() } = {}) {
  const requested = books?.length ? new Set(books) : null;
  const summary = {
    expectedVerses: 0,
    coveredVerses: 0,
    missingVerses: 0,
    expectedChapters: 0,
    completeChapters: 0,
    expectedBooks: 0,
    completeBooks: 0,
    books: [],
  };

  for (const [bookName, chapters] of expected) {
    if (requested && !requested.has(bookName)) continue;
    const book = {
      bookName,
      expectedVerses: 0,
      coveredVerses: 0,
      missingVerses: 0,
      expectedChapters: 0,
      completeChapters: 0,
      complete: true,
      chapters: [],
    };

    const bookCreators = new Map();
    for (const [chapter, expectedVerses] of chapters) {
      const stored = covered.get(bookName)?.get(chapter) ?? new Set();
      const missing = [...expectedVerses].filter(verse => !stored.has(verse));
      const extra = [...stored].filter(verse => !expectedVerses.has(verse));
      const chapterSummary = {
        chapter,
        expectedVerses: expectedVerses.size,
        coveredVerses: expectedVerses.size - missing.length,
        missingVerses: missing.length,
        missing,
        extraVerses: extra.length,
        extra,
        complete: missing.length === 0,
      };
      if (contributors) {
        chapterSummary.contributors = [];
        for (const [id, added] of contributors.get(`${bookName}|${chapter}`) ?? []) {
          const verses = [...added].filter(v => expectedVerses.has(v)).sort((a, b) => a - b);
          if (!verses.length) continue;
          if (!bookCreators.has(id)) {
            const user = users.get(id);
            const name = [user?.firstName, user?.lastName].map(s => s?.trim()).filter(Boolean).join(' ')
              || user?.email || (id ? `Unknown user (${id})` : 'Unknown creator');
            bookCreators.set(id, { id, name, count: 0 });
          }
          const creator = bookCreators.get(id);
          creator.count += verses.length;
          chapterSummary.contributors.push({ ...creator, count: verses.length, verses });
        }
        chapterSummary.contributors.sort((a, b) => a.verses[0] - b.verses[0] || byContribution(a, b));
      }
      book.chapters.push(chapterSummary);
      book.expectedChapters += 1;
      book.expectedVerses += expectedVerses.size;
      book.coveredVerses += chapterSummary.coveredVerses;
      book.missingVerses += missing.length;
      if (chapterSummary.complete) book.completeChapters += 1;
      else book.complete = false;
    }

    if (contributors) book.contributors = [...bookCreators.values()].sort(byContribution);
    book.complete = book.complete && book.expectedChapters > 0;
    summary.books.push(book);
    summary.expectedBooks += 1;
    summary.expectedChapters += book.expectedChapters;
    summary.expectedVerses += book.expectedVerses;
    summary.coveredVerses += book.coveredVerses;
    summary.missingVerses += book.missingVerses;
    summary.completeChapters += book.completeChapters;
    if (book.complete) summary.completeBooks += 1;
  }

  summary.coveredPercent = summary.expectedVerses
    ? (summary.coveredVerses / summary.expectedVerses) * 100
    : 0;
  return summary;
}

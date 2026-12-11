// Report verse-explanation coverage against the bundled BSB edition.
//
//   npm run report:verse-explanations
//   npm run report:verse-explanations -- --book "Psalms"
//   npm run report:verse-explanations -- --book "Psalms, Judges" --missing
//   npm run report:verse-explanations -- --partial
//   npm run report:verse-explanations -- --json
//
// Completion is exact verse-set coverage. The script never infers a chapter is
// complete from its highest stored verse or from the last chapter imported, so
// records added in any order produce the same answer.

import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../src/config/db.js';
import { canonicalBook } from '../src/modules/shared-study/normalization.js';
import {
  buildExpectedVerseSets,
  auditStoredVerseRows,
  collectCoveredVerseSets,
  formatVerseRanges,
  summarizeCoverage,
} from '../src/modules/bible/verseExplanationCoverage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const BSB_XML = path.join(
  here,
  '../src/modules/bible-translations/Holy-Bible-XML-Format/EnglishBereanBible.xml',
);

const help = `Usage: npm run report:verse-explanations -- [options]

Compares stored verse explanations with every verse in the bundled BSB edition.
A chapter or book is complete only when every expected BSB verse is present.

Options:
  --book "<name>"      Limit detail to one or more comma-separated books
  --missing            Show incomplete books/chapters and exact missing ranges
  --partial            Show only incomplete chapters with at least one explanation
  --json               Print machine-readable JSON
  --fail-on-missing    Exit with status 1 when any requested verse is missing
  -h, --help           Show this help
`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { books: [], missing: false, partial: false, json: false, failOnMissing: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = arg.startsWith('--book=') ? arg.slice('--book='.length) : null;
    if (arg === '-h' || arg === '--help') {
      process.stdout.write(help);
      process.exit(0);
    } else if (value !== null || arg === '--book') {
      const book = value ?? argv[++index];
      if (!book) fail('--book requires a value.');
      options.books.push(...book.split(',').map(part => part.trim()).filter(Boolean));
    } else if (arg === '--missing') {
      options.missing = true;
    } else if (arg === '--partial') {
      options.partial = true;
      options.missing = true;
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--fail-on-missing') {
      options.failOnMissing = true;
    } else if (arg.startsWith('-')) {
      fail(`Unknown option: ${arg}\n\n${help}`);
    } else {
      fail(`Unexpected argument: ${arg}\n\n${help}`);
    }
  }
  return options;
}

const options = parseArgs(process.argv.slice(2));
const requestedBooks = options.books.length
  ? options.books.map(name => {
    const bookName = canonicalBook(name);
    if (!bookName) fail(`Unknown Bible book: ${name}`);
    return bookName;
  })
  : [];

const [xml, rows, database] = await Promise.all([
  readFile(BSB_XML, 'utf8'),
  prisma.verseExplanation.findMany({
    select: { bookName: true, chapter: true, verseNumber: true, verseEnd: true },
  }),
  prisma.$queryRaw`SELECT current_database() AS name, host(inet_server_addr()) AS address`,
]);

try {
  const expected = buildExpectedVerseSets(xml);
  const { covered, unknownBooks } = collectCoveredVerseSets(rows);
  const rowAudit = auditStoredVerseRows(rows, expected);
  const summary = summarizeCoverage(expected, covered, { books: requestedBooks });
  const source = path.relative(path.join(here, '..'), BSB_XML);

  const databaseLabel = database[0]?.name
    ? `${database[0].name}${database[0].address ? ` @ ${database[0].address}` : ''}`
    : 'current database';

  if (options.json) {
    process.stdout.write(`${JSON.stringify({
      source,
      database: databaseLabel,
      records: rows.length,
      unknownBooks: [...unknownBooks],
      unexpectedVerses: rowAudit.unexpected,
      invalidRows: rowAudit.invalidRows,
      ...summary,
    }, null, 2)}\n`);
  } else {
    const number = value => Math.round(value).toLocaleString('en-US');
    const percent = summary.coveredPercent.toFixed(2);
    const lines = [
      'Verse explanation coverage (BSB)',
      `Source: ${source}`,
      `Database: ${databaseLabel}`,
      `Records: ${number(rows.length)}`,
      `Covered: ${number(summary.coveredVerses)} / ${number(summary.expectedVerses)} verses (${percent}%)`,
      `Chapters: ${number(summary.completeChapters)} / ${number(summary.expectedChapters)} complete`,
      `Books: ${number(summary.completeBooks)} / ${number(summary.expectedBooks)} complete`,
    ];

    if (unknownBooks.size) {
      lines.push('', `Unrecognized book names in the database: ${[...unknownBooks].join(', ')}`);
    }
    if (rowAudit.invalidRows.length) {
      lines.push('', `Invalid stored reference rows: ${rowAudit.invalidRows.length}`);
    }
    const requestedUnexpected = rowAudit.unexpected.filter(item =>
      !requestedBooks.length || requestedBooks.includes(item.bookName));
    if (requestedUnexpected.length) {
      lines.push('', 'Stored references outside the BSB index:');
      for (const item of requestedUnexpected) {
        lines.push(`  ${item.bookName} ${item.chapter}:${formatVerseRanges(item.verses)}`);
      }
    }

    if (requestedBooks.length) {
      for (const book of summary.books) {
        const chaptersToShow = book.chapters.filter(chapter =>
          !chapter.complete && (!options.partial || chapter.coveredVerses > 0));
        lines.push(
          '',
          `${book.bookName}: ${number(book.coveredVerses)} / ${number(book.expectedVerses)} verses, ` +
          `${book.completeChapters} / ${book.expectedChapters} chapters${book.complete ? ' — complete' : ''}`,
        );
        const chapters = options.missing ? chaptersToShow : book.chapters;
        if (!chapters.length) {
          lines.push(options.partial
            ? '  No partially covered chapters with gaps.'
            : '  No missing chapters.');
          continue;
        }
        for (const chapter of chapters) {
          const detail = chapter.complete
            ? `complete (${chapter.expectedVerses}/${chapter.expectedVerses})`
            : `missing ${chapter.missingVerses}/${chapter.expectedVerses}` +
              (options.missing ? ` — verse${chapter.missingVerses === 1 ? '' : 's'} ${formatVerseRanges(chapter.missing)}` : '');
          lines.push(`  ${book.bookName} ${chapter.chapter}: ${detail}`);
          if (chapter.extraVerses) {
            lines.push(`    outside BSB: ${formatVerseRanges(chapter.extra)}`);
          }
        }
      }
    } else {
      const complete = summary.books.filter(book => book.complete);
      const incomplete = summary.books.filter(book => !book.complete);
      if (options.partial) {
        const partialChapters = incomplete.flatMap(book =>
          book.chapters
            .filter(chapter => !chapter.complete && chapter.coveredVerses > 0)
            .map(chapter => ({ bookName: book.bookName, ...chapter })),
        );
        lines.push('', `Partially covered chapters with missing BSB verses (${partialChapters.length}):`);
        if (!partialChapters.length) {
          lines.push('  None.');
        } else {
          for (const chapter of partialChapters) {
            lines.push(
              `  ${chapter.bookName} ${chapter.chapter}: ${formatVerseRanges(chapter.missing)} ` +
              `(${chapter.coveredVerses}/${chapter.expectedVerses} covered)`,
            );
          }
        }
      } else {
        if (!options.missing) {
          lines.push(
            '',
            `Complete books (${complete.length}): ${complete.map(book => book.bookName).join(', ') || 'none'}`,
          );
        }
        lines.push('', `Incomplete books (${incomplete.length}):`);
        if (!incomplete.length) {
          lines.push('  None.');
        } else {
          lines.push('  Book                       Chapters        Verses          Missing');
          for (const book of incomplete) {
            lines.push(
              `  ${book.bookName.padEnd(25)} ${String(`${book.completeChapters}/${book.expectedChapters}`).padStart(8)} ` +
              `${String(`${book.coveredVerses}/${book.expectedVerses}`).padStart(15)} ` +
              `${String(book.missingVerses).padStart(9)}`,
            );
          }
        }
        if (options.missing) {
          lines.push('', 'Missing BSB verse numbers by chapter:');
          for (const book of incomplete) {
            for (const chapter of book.chapters.filter(item => !item.complete)) {
              lines.push(`  ${book.bookName} ${chapter.chapter}: ${formatVerseRanges(chapter.missing)}`);
            }
          }
        }
      }
    }

    process.stdout.write(`${lines.join('\n')}\n`);
  }

  if (options.failOnMissing && summary.missingVerses > 0) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}

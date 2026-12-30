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
Contributors are the recorded creators of existing explanations, not assignees.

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

function addedBy({ contributors, chapter }) {
  if (!contributors.length) return 'No entries';
  return contributors.map(({ name, count, verses }) =>
    chapter && contributors.length > 1
      ? `${name} (vv. ${formatVerseRanges(verses)})`
      : `${name} (${count})`).join('; ');
}

function missingReport(books, { partial, books: selected }) {
  const groups = books.map(book => ({
    name: book.bookName,
    chapters: book.chapters.filter(c => !c.complete && (!partial || c.coveredVerses > 0)),
  })).filter(group => group.chapters.length);
  const count = (n, noun) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;
  const total = chapters => chapters.reduce((sum, c) => sum + c.missingVerses, 0);
  const chapters = groups.flatMap(group => group.chapters);
  const lines = [partial ? 'Missing verse explanations — partially completed chapters' : 'Missing verse explanations (BSB)'];
  if (selected.length) lines.push(`Books selected: ${books.map(b => b.bookName).join(', ')}`);
  if (!chapters.length) {
    lines.push(partial ? 'No partially completed chapters with gaps.' : 'No missing verses.');
    return lines;
  }
  lines.push(`${count(total(chapters), 'verse')} missing across ${count(chapters.length, 'chapter')} in ${count(groups.length, 'book')}.`);
  if (partial) lines.push('Chapters with no explanations are excluded.');
  lines.push('Contributors added existing explanations. Example: 4–7 means verses 4 through 7.');

  const totalHeading = 'Total Missing';
  const row = (chapter, missing, amount, names) =>
    `  ${chapter.padEnd(9)}${missing.padEnd(24)}${amount.padStart(totalHeading.length)}   ${names}`.trimEnd();
  for (const group of groups) {
    lines.push('', `${group.name} — ${count(total(group.chapters), 'verse')} missing`);
    lines.push(row('Chapter', 'Missing verses', totalHeading, 'Contributors'));
    for (const c of group.chapters) {
      const ranges = formatVerseRanges(c.missing);
      const missing = c.coveredVerses ? ranges : `All (${ranges})`;
      const names = c.contributors.map(person => person.name).join(', ') || 'Not started';
      if (missing.length > 22) {
        lines.push(row(String(c.chapter), 'See below', String(c.missingVerses), names), `           ${missing}`);
      } else {
        lines.push(row(String(c.chapter), missing, String(c.missingVerses), names));
      }
    }
  }
  return lines;
}

const [xml, rows, database] = await Promise.all([
  readFile(BSB_XML, 'utf8'),
  prisma.verseExplanation.findMany({
    select: { bookName: true, chapter: true, verseNumber: true, verseEnd: true, createdBy: true },
  }),
  prisma.$queryRaw`SELECT current_database() AS name, host(inet_server_addr()) AS address`,
]);

try {
  const expected = buildExpectedVerseSets(xml);
  const { covered, unknownBooks, contributors } = collectCoveredVerseSets(rows);
  const creators = await prisma.systemUser.findMany({
    where: { id: { in: [...new Set(rows.map(row => row.createdBy).filter(Boolean))] } },
    select: { id: true, firstName: true, lastName: true, email: true },
  });
  const users = new Map(creators.map(user => [user.id, user]));
  const rowAudit = auditStoredVerseRows(rows, expected);
  const summary = summarizeCoverage(expected, covered, { books: requestedBooks, contributors, users });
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
    const lines = options.missing ? missingReport(summary.books, options) : [
      'Verse explanation coverage (BSB)',
      `Source: ${source}`,
      `Database: ${databaseLabel}`,
      `Records: ${number(rows.length)}`,
      `Covered: ${number(summary.coveredVerses)} / ${number(summary.expectedVerses)} verses (${percent}%)`,
      `Chapters: ${number(summary.completeChapters)} / ${number(summary.expectedChapters)} complete`,
      `Books: ${number(summary.completeBooks)} / ${number(summary.expectedBooks)} complete`,
      'Added by: creators of existing BSB verses (counts or verse ranges).',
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

    if (!options.missing && requestedBooks.length) {
      for (const book of summary.books) {
        lines.push(
          '',
          `${book.bookName}: ${number(book.coveredVerses)} / ${number(book.expectedVerses)} verses, ` +
          `${book.completeChapters} / ${book.expectedChapters} chapters${book.complete ? ' — complete' : ''}`,
          `  by: ${addedBy(book)}`,
        );
        for (const chapter of book.chapters) {
          const detail = chapter.complete
            ? `complete (${chapter.expectedVerses}/${chapter.expectedVerses})`
            : `missing ${chapter.missingVerses}/${chapter.expectedVerses}`;
          lines.push(`  ${book.bookName} ${chapter.chapter}: ${detail} | by: ${addedBy(chapter)}`);
          if (chapter.extraVerses) {
            lines.push(`    outside BSB: ${formatVerseRanges(chapter.extra)}`);
          }
        }
      }
    } else if (!options.missing) {
      const complete = summary.books.filter(book => book.complete);
      const incomplete = summary.books.filter(book => !book.complete);
      lines.push(
        '',
        `Complete books (${complete.length}):`,
        ...complete.map(book => `  ${book.bookName.padEnd(25)} ${addedBy(book)}`),
        '',
        `Incomplete books (${incomplete.length}):`,
      );
      if (!incomplete.length) {
        lines.push('  None.');
      } else {
        lines.push('  Book                       Chapters        Verses          Missing  Added by');
        for (const book of incomplete) {
          lines.push(
            `  ${book.bookName.padEnd(25)} ${String(`${book.completeChapters}/${book.expectedChapters}`).padStart(8)} ` +
            `${String(`${book.coveredVerses}/${book.expectedVerses}`).padStart(15)} ` +
            `${String(book.missingVerses).padStart(9)}  ${addedBy(book)}`,
          );
        }
      }
    }

    process.stdout.write(`${lines.join('\n')}\n`);
  }

  if (options.failOnMissing && summary.missingVerses > 0) process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}

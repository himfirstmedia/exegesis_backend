// Import book overviews exported from the editorial document.
//
//   python3 scripts/extract-book-overviews.py overview.html overviews.json
//   node --env-file=.env scripts/import-book-overviews.mjs overviews.json
//
// The import is keyed by canonical book name and replaces only the overview
// fields present in the source file. Editorial fields authored only in the
// admin screens (author, key people, quoted Scripture) are left untouched.
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { prisma } from '../src/config/db.js';
import { CANONICAL_BOOK_ORDER } from '../src/constants/bible-books.js';
import { backfillMissingOverviewTitles, defaultOverviewTitle } from '../src/modules/book-prologues/titles.js';

const OVERVIEW_FIELDS = ['summary', 'background', 'structure', 'authorDetail', 'audience', 'purpose', 'lessons', 'applications', 'chapters'];
const chapterCount = value => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;

const file = process.argv[2];
if (!file) throw new Error('Pass the JSON file produced by extract-book-overviews.py');

const rows = JSON.parse(await readFile(file, 'utf8'));
if (!Array.isArray(rows) || rows.length !== CANONICAL_BOOK_ORDER.length) {
  throw new Error(`Expected ${CANONICAL_BOOK_ORDER.length} book overviews`);
}
const names = rows.map(row => row.bookName);
if (new Set(names).size !== names.length || names.some(name => !CANONICAL_BOOK_ORDER.includes(name))) {
  throw new Error('The import contains an unknown or duplicate book name');
}

// Imported content is created by the default admin when no editor exists yet.
const defaultAdmin = await prisma.systemUser.findUnique({
  where: { email: 'admin@gmail.com' },
  select: { id: true },
});
const defaultAdminId = defaultAdmin?.id || null;

for (const row of rows) {
  const fields = Object.fromEntries(OVERVIEW_FIELDS.map(field => [field, row[field]]));
  fields.chapters = chapterCount(fields.chapters);
  fields.structure = fields.structure.map(section => ({
    range: String(section.range || '').trim(),
    title: String(section.title || '').trim(),
    ...(section.details?.length ? { details: section.details.map(String) } : {}),
  }));
  fields.applications = fields.applications.map(String);
  if (fields.structure.some(section => !section.title)) {
    throw new Error(`Every chapter section needs a title (${row.bookName})`);
  }
  const existing = await prisma.bookPrologue.findUnique({ where: { bookName: row.bookName } });
  const data = {
    ...fields,
    title: existing?.title?.trim() || defaultOverviewTitle({ bookName: row.bookName, keyTheme: existing?.keyTheme }),
    sortOrder: CANONICAL_BOOK_ORDER.indexOf(row.bookName),
  };
  await prisma.bookPrologue.upsert({
    where: { bookName: row.bookName },
    create: { bookName: row.bookName, ...data, createdBy: defaultAdminId, updatedBy: defaultAdminId },
    update: data,
  });
}

const backfill = await backfillMissingOverviewTitles(prisma);
console.log(`Imported ${rows.length} book overviews (${backfill.updated} titles backfilled)`);
await prisma.$disconnect();

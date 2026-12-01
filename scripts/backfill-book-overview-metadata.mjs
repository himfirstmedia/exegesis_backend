// Backfill the editorial metadata the Google Doc import does not provide
// (short author, key theme, readable title) and record the default admin as
// the creator of imported overviews.
//
//   node --env-file=.env scripts/backfill-book-overview-metadata.mjs
//   node --env-file=.env scripts/backfill-book-overview-metadata.mjs overviews.json
//
// Passing the extracted JSON also verifies that the live rows still contain
// every overview field from the source document, Genesis through Revelation.
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import { prisma } from '../src/config/db.js';
import { CANONICAL_BOOK_ORDER } from '../src/constants/bible-books.js';

const DEFAULT_ADMIN_EMAIL = 'admin@gmail.com';

// The source document explains each book's message but does not have a
// dedicated "key theme" heading. These short themes match the pattern already
// used by the older overview rows and keep the admin cards complete.
const KEY_THEMES = {
  Deuteronomy: 'Covenant renewal, wholehearted love for God, and faithful obedience',
  '1 Corinthians': 'The gospel, unity, holiness, spiritual gifts, and love in the church',
  '2 Corinthians': "Paul's apostolic ministry, comfort in suffering, and the power of grace",
  Galatians: 'Justification by faith, Christian freedom, and life in the Spirit',
  Ephesians: 'Grace, unity in Christ, the church, and spiritual warfare',
  Philippians: 'Joy in Christ, humility, partnership in the gospel, and contentment',
  Colossians: 'The supremacy of Christ, spiritual maturity, and new life in Him',
  '1 Thessalonians': 'Faith, love, hope, and readiness for the return of Christ',
  '2 Thessalonians': 'Perseverance in persecution, divine justice, and the coming of Christ',
  '1 Timothy': 'Sound doctrine, godly leadership, and order in the church',
  '2 Timothy': 'Faithful endurance, the authority of Scripture, and guarding the gospel',
  Titus: 'Sound doctrine, good works, and godly leadership in Crete',
  Philemon: 'Forgiveness, reconciliation, and Christian love across social boundaries',
  Hebrews: 'The supremacy of Christ, His eternal priesthood, and the new covenant',
  James: 'Practical faith, wisdom, endurance, and good works',
  '1 Peter': 'Living hope through suffering, holiness, and grace in trials',
  '2 Peter': 'Spiritual growth, discernment against false teaching, and the day of the Lord',
  '1 John': 'Assurance of salvation, love, truth, and fellowship with God',
  '2 John': 'Walking in truth and love while guarding against deception',
  '3 John': 'Truth, hospitality, and faithful support for gospel workers',
  Jude: 'Contending for the faith and guarding against false teaching',
};

const REQUIRED_FIELDS = [
  'title',
  'summary',
  'background',
  'author',
  'authorDetail',
  'audience',
  'purpose',
  'lessons',
  'keyTheme',
  'chapters',
  'structure',
  'applications',
];

const firstLine = (value) => String(value || '').split('\n').map(line => line.trim()).find(Boolean) || '';
const isFallbackTitle = (title, bookName) =>
  !title?.trim() || title.trim().toLowerCase() === `${bookName} overview`.toLowerCase();
const isEmpty = (value) =>
  value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0);

const normalize = (row) => ({
  summary: row.summary,
  background: row.background,
  structure: row.structure,
  authorDetail: row.authorDetail,
  audience: row.audience,
  purpose: row.purpose,
  lessons: row.lessons,
  applications: row.applications,
  chapters: row.chapters,
});

const main = async () => {
  const sourceFile = process.argv[2];
  const admin = await prisma.systemUser.findUnique({
    where: { email: DEFAULT_ADMIN_EMAIL },
    select: { id: true, firstName: true, lastName: true, username: true },
  });
  if (!admin) throw new Error(`Default admin ${DEFAULT_ADMIN_EMAIL} was not found`);

  const rows = await prisma.bookPrologue.findMany({ orderBy: { sortOrder: 'asc' } });
  const byName = new Map(rows.map(row => [row.bookName, row]));
  const missingBooks = CANONICAL_BOOK_ORDER.filter(name => !byName.has(name));
  if (missingBooks.length) throw new Error(`Missing books: ${missingBooks.join(', ')}`);

  let metadataUpdates = 0;
  for (const bookName of CANONICAL_BOOK_ORDER) {
    const row = byName.get(bookName);
    const author = row.author?.trim() || firstLine(row.authorDetail) || null;
    const existingTheme = row.keyTheme?.trim() || '';
    const themeFromTitle = row.title?.includes(': ') ? row.title.split(': ').slice(1).join(': ').trim() : '';
    const keyTheme = existingTheme || KEY_THEMES[bookName] || themeFromTitle || null;
    const title = isFallbackTitle(row.title, bookName) && keyTheme
      ? `${bookName}: ${keyTheme}`
      : row.title;

    const patch = {};
    if (author && author !== row.author) patch.author = author;
    if (keyTheme && keyTheme !== row.keyTheme) patch.keyTheme = keyTheme;
    if (title && title !== row.title) patch.title = title;
    if (Object.keys(patch).length) {
      await prisma.bookPrologue.update({ where: { bookName }, data: patch });
      metadataUpdates += 1;
    }
  }

  // Raw SQL keeps the audit timestamps produced by the import intact while
  // attributing imported content to the default admin account.
  const creators = await prisma.$executeRaw`
    UPDATE book_prologues SET created_by = ${admin.id} WHERE created_by IS NULL`;
  const editors = await prisma.$executeRaw`
    UPDATE book_prologues SET updated_by = ${admin.id} WHERE updated_by IS NULL`;

  if (sourceFile) {
    const source = JSON.parse(await readFile(sourceFile, 'utf8'));
    if (!Array.isArray(source) || source.length !== CANONICAL_BOOK_ORDER.length) {
      throw new Error(`Expected ${CANONICAL_BOOK_ORDER.length} source overviews`);
    }
    for (const expected of source) {
      const row = byName.get(expected.bookName);
      if (!row) throw new Error(`Source book missing from database: ${expected.bookName}`);
      const actual = normalize(row);
      const wanted = normalize(expected);
      if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
        throw new Error(`Overview content differs from the source document: ${expected.bookName}`);
      }
    }
    console.log(`Verified ${source.length} overviews against ${sourceFile}`);
  }

  const refreshed = await prisma.bookPrologue.findMany({ orderBy: { sortOrder: 'asc' } });
  const missing = refreshed.flatMap(row =>
    REQUIRED_FIELDS.filter(field => isEmpty(row[field])).map(field => `${row.bookName}.${field}`));
  const badRanges = refreshed.flatMap(row =>
    (row.structure || [])
      .filter(section => !section.range?.trim() && !/^Overall Progression/i.test(section.title || ''))
      .map(section => `${row.bookName}: ${section.title || '(untitled)'}`));

  console.log(`Books: ${refreshed.length}/${CANONICAL_BOOK_ORDER.length}`);
  console.log(`Metadata updated: ${metadataUpdates}; creators attributed: ${creators}; editors attributed: ${editors}`);
  console.log(`Missing required fields: ${missing.length}${missing.length ? ` -> ${missing.join(', ')}` : ''}`);
  console.log(`Chapter sections without a range: ${badRanges.length}${badRanges.length ? ` -> ${badRanges.join(', ')}` : ''}`);
  if (missing.length || badRanges.length) process.exitCode = 1;
};

main()
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

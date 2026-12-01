// Fill the Key Scripture card for book overviews that have none.
//
//   node scripts/backfill-book-prologue-scripture.mjs [--dry-run]
//
// The editorial overview import never carried quoted Scripture, so 23 books
// rendered their detail page without the Key Scripture card. Each prologue
// already lists Key Verses as "Book 1:2 (BSB) — note"; this script resolves
// those references against the bundled Berean Standard Bible so the quoted text
// is the real translation text rather than a paraphrase.
import 'dotenv/config';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prisma } from '../src/config/db.js';
import { CANONICAL_BOOK_ORDER } from '../src/constants/bible-books.js';

const dryRun = process.argv.includes('--dry-run');
const here = path.dirname(fileURLToPath(import.meta.url));
const BSB_XML = path.join(
  here,
  '../src/modules/bible-translations/Holy-Bible-XML-Format/EnglishBereanBible.xml',
);
const SINGLE_CHAPTER = new Set(['Obadiah', 'Philemon', '2 John', '3 John', 'Jude']);
const MAX_ENTRIES = 5;

const decode = (value) =>
  value
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();

/** Map of every BSB verse, keyed book:chapter:verse (book = canonical number). */
function parseBible(xml) {
  const verses = new Map();
  const token = /<book number="(\d+)">|<chapter number="(\d+)">|<verse number="(\d+)">([\s\S]*?)<\/verse>/g;
  let book = 0;
  let chapter = 0;
  let match;
  while ((match = token.exec(xml))) {
    if (match[1]) {
      book = Number(match[1]);
      chapter = 0;
    } else if (match[2]) {
      chapter = Number(match[2]);
    } else {
      verses.set(`${book}:${chapter}:${match[3]}`, decode(match[4]));
    }
  }
  return verses;
}

/** "Deuteronomy 6:4–5 (BSB)" / "Jude 20–21 (BSB)" → { bookName, chapter, start, end } */
function parseReference(line) {
  const match = String(line).match(/^(.+?)\s+(\d+)(?::(\d+)(?:\s*[–—-]\s*(\d+))?|\s*[–—-]\s*(\d+))?\s*\(([A-Z]{2,6})\)/);
  if (!match) return null;
  const bookName = match[1].trim();
  if (!CANONICAL_BOOK_ORDER.includes(bookName)) return null;
  const singleChapter = SINGLE_CHAPTER.has(bookName);
  if (match[3] != null) {
    return {
      bookName,
      chapter: Number(match[2]),
      start: Number(match[3]),
      end: match[4] ? Number(match[4]) : null,
      translation: match[6],
    };
  }
  // Single-chapter books write "Jude 20–21" (occasionally "Jude 20:1").
  return {
    bookName,
    chapter: singleChapter ? 1 : Number(match[2]),
    start: singleChapter ? Number(match[2]) : 1,
    end: singleChapter && match[5] ? Number(match[5]) : null,
    translation: match[6],
  };
}

const xml = await readFile(BSB_XML, 'utf8');
const bible = parseBible(xml);
console.log(`parsed ${bible.size} BSB verses`);

const rows = await prisma.bookPrologue.findMany({ orderBy: [{ sortOrder: 'asc' }] });
let updated = 0;
const unresolved = [];

for (const row of rows) {
  if (Array.isArray(row.keyScripture) && row.keyScripture.length) continue;
  const entries = [];
  for (const line of row.keyVerses || []) {
    if (entries.length >= MAX_ENTRIES) break;
    const ref = parseReference(line);
    if (!ref) continue;
    const bookNumber = CANONICAL_BOOK_ORDER.indexOf(ref.bookName) + 1;
    const end = ref.end || ref.start;
    const texts = [];
    for (let verse = ref.start; verse <= end; verse += 1) {
      const text = bible.get(`${bookNumber}:${ref.chapter}:${verse}`);
      if (text) texts.push(text);
    }
    if (!texts.length) continue;
    const single = SINGLE_CHAPTER.has(ref.bookName);
    entries.push({
      bookName: ref.bookName,
      chapter: ref.chapter,
      verse: ref.start,
      translation: ref.translation,
      reference: `${ref.bookName} ${single ? ref.start : `${ref.chapter}:${ref.start}`}${ref.end ? `–${ref.end}` : ''} (${ref.translation})`,
      text: texts.join(' '),
    });
  }
  if (!entries.length) {
    unresolved.push(row.bookName);
    continue;
  }
  console.log(`${dryRun ? 'would add' : 'add'} ${entries.length} key scriptures to ${row.bookName}`);
  if (!dryRun) {
    await prisma.bookPrologue.update({ where: { bookName: row.bookName }, data: { keyScripture: entries } });
  }
  updated += 1;
}

console.log(JSON.stringify({ dryRun, updated, unresolved }, null, 2));
await prisma.$disconnect();

import { Prisma } from '@prisma/client';
import { prisma } from '../../config/db.js';
import { strongsKey } from '../shared-study/normalization.js';
import { splitSurfaceText } from './surfaceText.js';

function headingRank(text, query) {
  const { gloss } = splitSurfaceText(text, { compactDash: true });
  const parts = gloss.toLowerCase().split(/\s*[/／]\s*/u);
  if (parts[0] === query) return 0;
  if (parts.includes(query)) return 1;
  if (parts[0].startsWith(query)) return 2;
  if (gloss.toLowerCase().includes(query)) return 3;
  return text?.toLowerCase().includes(query) ? 4 : 5;
}

// A book may contain many headings for one ID. Use the matching one for
// the preview, without changing the order of the expanded study pages.
export function rankStudies(entry, term) {
  if (!term || !entry.contextualStudies.length) return entry;
  const query = term.toLowerCase();
  const rank = study => headingRank(study.surfaceText, query);
  const best = entry.contextualStudies.reduce((a, b) => rank(b) < rank(a) ? b : a);
  return {
    ...entry, contextualStudyCount: entry.contextualStudyCount ?? entry.contextualStudies.length,
    contextualStudies: rank(best) > 3 && headingRank(entry.shortDefinition, query) < 4 ? [] : [best],
  };
}

const visible = Prisma.sql`s.language_code = 'en' AND (
  EXISTS (SELECT 1 FROM verse_explanations e WHERE e.shared_study_id = s.id)
  OR EXISTS (SELECT 1 FROM daily_verse v WHERE v.shared_study_id = s.id AND v.is_published)
  OR EXISTS (SELECT 1 FROM daily_devotion d WHERE d.shared_study_id = s.id AND d.is_published)
)`;

// Group before pagination: a frequent word can have thousands of notes.
// Mirror getEditorialReferences' visibility rules and return only the best
// matching heading per identifier, never the notes for the entire result set.
async function matchingHeadings(query, prefix) {
  return prisma.$queryRaw`
    WITH headings AS (
      SELECT l.strongs_id AS id, w.id AS "wordId", w.surface_text AS heading,
        lower(trim(regexp_replace(w.surface_text, '([/／—–]|[[:space:]]-).*', ''))) AS first
      FROM study_words w
      JOIN study_word_strongs l ON l.study_word_id = w.id
      JOIN passage_studies s ON s.id = w.study_id
      WHERE strpos(lower(w.surface_text), ${query}) > 0
        AND starts_with(l.strongs_id, ${prefix})
        AND ${visible}
    )
    SELECT DISTINCT ON (id) id, "wordId", heading
    FROM headings
    ORDER BY id, (first = ${query}) DESC,
      starts_with(first, ${query}) DESC, length(heading), "wordId"`;
}

export async function searchPage(where, term, language, offset, limit) {
  const query = term.toLowerCase();
  const prefix = { greek: 'G', hebrew: 'H' }[language?.toLowerCase()] || '';
  const [dictionary, headings] = await Promise.all([
    prisma.strongsDictionary.findMany({
      where, select: { strongsId: true, shortDefinition: true, originalWord: true, transliteration: true },
    }),
    term ? matchingHeadings(query, prefix) : [],
  ]);
  const matches = new Map();
  for (const row of dictionary) {
    const key = strongsKey(row.strongsId);
    const exact = [row.originalWord, row.transliteration].some(s => s?.toLowerCase() === query);
    const rank = exact ? 0 : headingRank(row.shortDefinition, query);
    if (!matches.has(key) || matches.get(key).rank > rank) matches.set(key, { key, rank });
  }
  for (const { id, wordId, heading } of headings) {
    const key = strongsKey(id);
    const rank = Math.min(matches.get(key)?.rank ?? Infinity, headingRank(heading, query));
    matches.set(key, { key, rank, wordId });
  }
  const order = new Intl.Collator('en', { numeric: true });
  const sorted = [...matches.values()].sort((a, b) => a.rank - b.rank || order.compare(a.key, b.key));
  return { page: sorted.slice(offset, offset + limit), total: sorted.length };
}

export async function searchStudies(page) {
  const hits = page.filter(row => row.wordId);
  if (!hits.length) return new Map();
  const rows = await prisma.$queryRaw`
    WITH studies AS (
      SELECT l.strongs_id, w.id, count(*) OVER (PARTITION BY l.strongs_id)::int AS total
      FROM study_word_strongs l JOIN study_words w ON w.id = l.study_word_id
      JOIN passage_studies s ON s.id = w.study_id
      WHERE l.strongs_id IN (${Prisma.join(hits.map(row => row.key))}) AND ${visible}
    )
    SELECT t.strongs_id AS key, t.total, w.surface_text AS "surfaceText", w.contextual_meaning AS "customDefinition",
      w.sort_order AS "sortOrder", b.name AS "bookName", p.start_chapter AS chapter,
      p.start_verse AS "verseNumber", s.bible_edition_id AS "bibleVersion",
      CASE WHEN p.start_chapter = p.end_chapter AND p.end_verse > p.start_verse
        THEN p.end_verse END AS "verseEnd"
    FROM studies t JOIN study_words w ON w.id = t.id JOIN passage_studies s ON s.id = w.study_id
    JOIN scripture_passages p ON p.id = s.passage_id JOIN bible_books b ON b.id = p.book_id
    WHERE (t.strongs_id, t.id) IN (${Prisma.join(hits.map(row => Prisma.sql`(${row.key}, ${row.wordId})`))})`;
  return new Map(rows.map(({ key, total, surfaceText, customDefinition, sortOrder, ...reference }) =>
    [key, { total, study: { surfaceText, customDefinition, sortOrder, reference } }]));
}

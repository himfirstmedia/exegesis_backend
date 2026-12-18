import { prisma } from "../../config/db.js";
import { Prisma } from "@prisma/client";

const datedActivity = Prisma.sql`GREATEST(created_on, updated_on)`;
const studyActivity = Prisma.sql`s.created_on`;

function afterCursor(cursor, activity, passage) {
  if (!cursor) return Prisma.empty;
  const boundary = Prisma.sql`(${cursor.bookName}, ${BigInt(cursor.chapter)}, ${BigInt(cursor.verseNumber)}, ${BigInt(cursor.id)})`;
  if (cursor.activity === null) {
    return Prisma.sql`AND ${activity} IS NULL AND ${passage} > ${boundary}`;
  }
  return Prisma.sql`AND (
    ${activity} IS NULL OR ${activity} < ${cursor.activity}::timestamp
    OR (${activity} = ${cursor.activity}::timestamp AND ${passage} > ${boundary})
  )`;
}

/** Rank only page candidates. Dated rows can stream from the activity index;
 * undated legacy rows still use their linked study creation date. */
export function browseVerseExplanationPage(offset, size, cursor, versions = []) {
  const candidates = offset + size;
  const edition = versions.length
    ? Prisma.sql`AND lower(v.bible_version) IN (${Prisma.join(versions.map(id => id.toLowerCase()))})`
    : Prisma.empty;
  return Promise.all([
    prisma.$queryRaw`
      WITH dated AS (
        SELECT id, book_name, chapter, verse_number,
               ${datedActivity} AS activity, NULL::timestamp AS study_created_on
        FROM verse_explanations v
        WHERE (created_on IS NOT NULL OR updated_on IS NOT NULL)
          ${edition}
          ${afterCursor(cursor, datedActivity, Prisma.sql`(book_name, chapter, verse_number, id)`)}
        ORDER BY activity DESC, book_name, chapter, verse_number, id
        LIMIT ${candidates}
      ), undated AS (
        SELECT v.id, v.book_name, v.chapter, v.verse_number,
               s.created_on AS activity, s.created_on AS study_created_on
        FROM verse_explanations v
        LEFT JOIN passage_studies s ON s.id = v.shared_study_id
        WHERE v.created_on IS NULL AND v.updated_on IS NULL
          ${edition}
          ${afterCursor(cursor, studyActivity, Prisma.sql`(v.book_name, v.chapter, v.verse_number, v.id)`)}
        ORDER BY activity DESC NULLS LAST, v.book_name, v.chapter, v.verse_number, v.id
        LIMIT ${candidates}
      )
      SELECT id, activity, book_name AS "bookName", chapter, verse_number AS "verseNumber",
             study_created_on AS "studyCreatedOn"
      FROM (SELECT * FROM dated UNION ALL SELECT * FROM undated) AS ranked
      ORDER BY activity DESC NULLS LAST, book_name, chapter, verse_number, id
      LIMIT ${size} OFFSET ${offset}
    `,
    prisma.verseExplanation.count(versions.length
      ? { where: { bibleVersion: { in: versions, mode: "insensitive" } } }
      : undefined),
  ]);
}

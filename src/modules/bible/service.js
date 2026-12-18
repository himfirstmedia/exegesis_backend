import { serializeBigInt } from "../../utils/helpers.js";
import { planRowPatch } from "../../utils/rowPatch.js";
import { validVerseRange, verseEndData } from '../../utils/verseRange.js';
import { localizeListPreviews } from '../admin/listPreview.js';
import { prisma } from "../../config/db.js";
import { canonicalBookIndex } from "../../constants/bible-books.js";
import { getVerse, getVerses, hasNkjv } from "../../modules/bible-translations/service.js";
import { cache } from "../../services/cacheService.js";
import {
  normalizeLanguage,
  translateLongText,
  translateMany,
} from "../../utils/translator.js";
import { parseLocalDate, utcToday } from "../../utils/dates.js";
import {
  translateDailyDevotionContent,
  translateDailyExegesisContent,
  translateDailyVerseContent,
} from "./dailyContentTranslation.js";
import { shapeDailyDevotion } from "./dailyDevotionShape.js";
import {
  SOURCE_LANGUAGE,
  withContentLanguage,
} from "../../utils/contentLanguage.js";
import { sharedStudyReaders } from "../shared-study/client.js";
import { deleteUnusedStudies, hydrateStudies, projectStudy, SharedStudyError, writeStudy } from "../shared-study/repository.js";
import { updateExplanationChildren } from "./verseExplanationRowUpdates.js";
import { timeDependency } from "../../services/requestTiming.js";
import { canonicalBook, hasInvalidStrongsIds, parseStrongsIds, strongsAliases, strongsKey, strongsText } from "../shared-study/normalization.js";
import { generateNkjvStudy, isNkjv } from "../ai/service.js";
import { readerEdition, editionId } from "./readerEdition.js";
import { cachedVerseExplanationList, invalidateVerseExplanationLists } from "./verseExplanationListCache.js";
import { browseVerseExplanationPage } from "./verseExplanationBrowse.js";
import { withWordStudyDisplay, wordStudyGlossInput, translatedWordStudyGloss, WORD_STUDY_GLOSS_OPTIONS } from "../strongs/surfaceText.js";
import { withOriginalStudyHeadword } from "../strongs/originalHeadword.js";

const sharedStudy = () => sharedStudyReaders(prisma);

// Daily verses always need displayable text. If the stored bibleVersion has no
// bundled XML (e.g. "WEB" from the app's local JSON list) we fall back to KJV
// and only warn once per missing translation instead of on every fetch.
const missingTranslationWarned = new Set();
const DEFAULT_VERSE_TRANSLATION = "KJV";
const journalPromptDatabaseWarnings = new Set();

export const fetchVerseTextWithFallback = async (
  bibleVersion,
  bookName,
  chapter,
  verseNumber,
  verseEnd,
) => {
  if (verseEnd && Number(verseEnd) > Number(verseNumber)) {
    if (!validVerseRange(verseNumber, verseEnd)) return { text: '', translation: bibleVersion };
    const numbers = Array.from({ length: Number(verseEnd) - Number(verseNumber) + 1 }, (_, i) => Number(verseNumber) + i);
    let rows = await Promise.all(numbers.map(verse => fetchVerseTextWithFallback(bibleVersion, bookName, chapter, verse)));
    if (new Set(rows.map(row => row.translation)).size > 1) rows = await Promise.all(numbers.map(verse => fetchVerseTextWithFallback('KJV', bookName, chapter, verse)));
    return { text: rows.every(row => row.text) ? rows.map((row, i) => `${numbers[i]}. ${row.text}`).join('\n') : '', translation: rows[0]?.translation || bibleVersion };
  }
  try {
    const verseData = await getVerse(
      bibleVersion,
      bookName,
      chapter,
      verseNumber,
    );
    if (verseData?.text) {
      return { text: verseData.text, translation: bibleVersion };
    }
  } catch (e) {
    if (
      String(bibleVersion || "").toUpperCase() !== DEFAULT_VERSE_TRANSLATION
    ) {
      const key = String(bibleVersion || "");
      if (!missingTranslationWarned.has(key)) {
        missingTranslationWarned.add(key);
        console.warn(
          `Daily verse: translation "${bibleVersion}" unavailable (${e.message}) — falling back to ${DEFAULT_VERSE_TRANSLATION}`,
        );
      }
      try {
        const fallback = await getVerse(
          DEFAULT_VERSE_TRANSLATION,
          bookName,
          chapter,
          verseNumber,
        );
        if (fallback?.text) {
          return {
            text: fallback.text,
            translation: DEFAULT_VERSE_TRANSLATION,
          };
        }
      } catch {
        /* both translations failed — return empty */
      }
    } else {
      console.warn("Could not fetch verse text for daily verse:", e.message);
    }
  }
  return { text: "", translation: bibleVersion || DEFAULT_VERSE_TRANSLATION };
};

export const addHighlight = async (data, userId) => {
  const { bookName, chapter, verseNumber, verseNumbers, colorId, note, lang } =
    data;

  if (!bookName || !chapter || !colorId) {
    return {
      status: 400,
      message: "bookName, chapter, and colorId are required",
    };
  }

  const verses = verseNumbers || (verseNumber ? [verseNumber] : []);
  if (verses.length === 0)
    return { status: 400, message: "verseNumber or verseNumbers is required" };

  const added = [];
  const failedVerses = [];

  // Retry transient connection blips (managed Postgres proxies like Railway
  // occasionally drop connections mid-request; without a retry this surfaced
  // to users as "Failed to highlight"). Non-transient errors still throw.
  const withRetries = async (fn) => {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fn();
      } catch (err) {
        const transient =
          err?.code === "P1001" || // can't reach database
          err?.code === "P1008" || // operations timed out (pool)
          err?.code === "P2024" || // timed out fetching a connection
          err?.code === "P1017" || // server closed the connection
          /reach database|connection|ECONNRESET|ETIMEDOUT/i.test(
            err?.message || "",
          );
        if (!transient) throw err;
        lastErr = err;
        await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
      }
    }
    throw lastErr;
  };

  for (const v of verses) {
    try {
      // Atomic write per verse: find the existing highlight (if any) and
      // upsert — re-highlighting with the same or a new colour is an
      // idempotent update, never an error and never a duplicate row (the
      // table has no unique constraint, so find→create could also race).
      const highlight = await withRetries(async () => {
        const existing = await prisma.highlight.findFirst({
          where: {
            createdBy: userId,
            bookName,
            chapter: BigInt(chapter),
            verseNumber: BigInt(v),
          },
          select: { id: true },
        });
        if (existing) {
          return prisma.highlight.update({
            where: { id: existing.id },
            data: {
              colorId: BigInt(colorId),
              note: note || null,
              updatedOn: new Date(),
            },
          });
        }
        return prisma.highlight.create({
          data: {
            bookName,
            chapter: BigInt(chapter),
            verseNumber: BigInt(v),
            colorId: BigInt(colorId),
            note: note || null,
            createdBy: userId,
            createdOn: new Date(),
          },
        });
      });
      added.push({
        id: Number(highlight.id),
        bookName: highlight.bookName,
        chapter: Number(highlight.chapter),
        verseNumber: Number(highlight.verseNumber),
        colorId: Number(highlight.colorId),
        note: highlight.note,
        createdBy: highlight.createdBy,
        createdOn: highlight.createdOn
          ? highlight.createdOn.toISOString()
          : null,
      });
    } catch (error) {
      console.error("Error adding highlight:", error.message);
      failedVerses.push(v);
    }
  }

  // Replaying the whole request is safe because writes are upserts. Returning
  // a retryable status ensures the app queues partial/transient failures
  // instead of incorrectly marking every local highlight as synchronized.
  if (failedVerses.length > 0) {
    return {
      status: 503,
      message: "Some highlights could not be saved; retry is required",
      data: added,
    };
  }

  return { status: 200, message: "Highlight added successfully", data: added };
};

export const getHighlights = async (data, userId) => {
  const {
    bookName,
    chapter,
    verseNumber,
    colorId,
    page = 1,
    pageSize = 20,
  } = data;
  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 20, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  const whereClause = { createdBy: userId };
  if (bookName) whereClause.bookName = bookName;
  if (chapter) whereClause.chapter = BigInt(chapter);
  if (verseNumber) whereClause.verseNumber = BigInt(verseNumber);
  if (colorId) whereClause.colorId = BigInt(colorId);

  const [highlights, totalCount] = await Promise.all([
    prisma.highlight.findMany({
      where: whereClause,
      skip: offset,
      take: pageSizeNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.highlight.count({ where: whereClause }),
  ]);

  const serializedHighlights = highlights.map((h) => ({
    id: Number(h.id),
    bookName: h.bookName,
    chapter: Number(h.chapter),
    verseNumber: Number(h.verseNumber),
    colorId: Number(h.colorId),
    note: h.note,
    createdBy: h.createdBy,
    createdOn: h.createdOn ? h.createdOn.toISOString() : null,
  }));

  const totalPages = Math.ceil(totalCount / pageSizeNum);
  return {
    status: 200,
    message: "Highlights fetched successfully",
    data: {
      highlights: serializedHighlights,
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
    },
  };
};

export const deleteHighlight = async (data, userId) => {
  const { highlightId, bookName, chapter, verseNumber } = data;
  if (!highlightId && (!bookName || !chapter || !verseNumber)) {
    return {
      status: 400,
      message:
        "highlightId or bookName, chapter, and verseNumber are required",
    };
  }

  // Reference-based deletion lets the app queue a removal before an offline
  // highlight has a server-generated ID. deleteMany is intentionally
  // idempotent so replaying a queued removal is safe.
  const where = highlightId
    ? { id: BigInt(highlightId), createdBy: userId }
    : {
        createdBy: userId,
        bookName,
        chapter: BigInt(chapter),
        verseNumber: BigInt(verseNumber),
      };
  await prisma.highlight.deleteMany({ where });
  return { status: 200, message: "Highlight deleted successfully" };
};

export const addReadHistory = async (data, userId) => {
  const { bookName, chapter, verseNumber } = data;
  if (!bookName || !chapter || !verseNumber)
    return {
      status: 400,
      message: "bookName, chapter, and verseNumber are required",
    };

  const readHistory = await prisma.readHistory.upsert({
    where: {
      createdBy_bookName_chapter_verseNumber: {
        createdBy: userId,
        bookName,
        chapter: BigInt(chapter),
        verseNumber: BigInt(verseNumber),
      },
    },
    update: { createdOn: new Date() },
    create: {
      bookName,
      chapter: BigInt(chapter),
      verseNumber: BigInt(verseNumber),
      createdBy: userId,
      createdOn: new Date(),
    },
  });
  // Fresh verse recorded or timestamp updated — ensure Home recomputes the chapter percentage now.
  await cache.del("bible", `home-stats:${userId}`).catch(() => {});
  return {
    status: 200,
    message: "Read history updated successfully",
    data: {
      id: Number(readHistory.id),
      bookName: readHistory.bookName,
      chapter: Number(readHistory.chapter),
      verseNumber: Number(readHistory.verseNumber),
      createdBy: readHistory.createdBy,
      createdOn: readHistory.createdOn
        ? readHistory.createdOn.toISOString()
        : null,
    },
  };
};

export const getReadHistory = async (data, userId) => {
  const { bookName, chapter, page = 1, pageSize = 20 } = data;
  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 20, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  const whereClause = { createdBy: userId };
  if (bookName) whereClause.bookName = bookName;
  if (chapter) whereClause.chapter = BigInt(chapter);

  const [readHistories, totalCount] = await Promise.all([
    prisma.readHistory.findMany({
      where: whereClause,
      skip: offset,
      take: pageSizeNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.readHistory.count({ where: whereClause }),
  ]);

  const serialized = readHistories.map((h) => ({
    id: Number(h.id),
    bookName: h.bookName,
    chapter: Number(h.chapter),
    verseNumber: Number(h.verseNumber),
    createdBy: h.createdBy,
    createdOn: h.createdOn ? h.createdOn.toISOString() : null,
  }));

  const totalPages = Math.ceil(totalCount / pageSizeNum);
  return {
    status: 200,
    message: "Read history fetched successfully",
    data: {
      readHistories: serialized,
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
    },
  };
};

export const getLastReadPosition = async (data, userId) => {
  const { bookName } = data;
  if (!bookName) {
    return { status: 400, message: "Book name is required" };
  }

  const lastRead = await prisma.readHistory.findFirst({
    where: { createdBy: userId, bookName },
    orderBy: [{ createdOn: "desc" }, { id: "desc" }],
  });

  return {
    status: 200,
    message: lastRead
      ? "Last read position fetched successfully"
      : "No saved reading position found",
    data: lastRead
      ? {
          bookName: lastRead.bookName,
          chapter: Number(lastRead.chapter),
          verseNumber: Number(lastRead.verseNumber),
          createdOn: lastRead.createdOn?.toISOString() ?? null,
        }
      : null,
  };
};

export const deleteReadHistory = async (data, userId) => {
  const { readHistoryIds } = data;
  if (!readHistoryIds || !Array.isArray(readHistoryIds))
    return { status: 400, message: "Read history IDs are required" };

  await prisma.readHistory.deleteMany({
    where: { id: { in: readHistoryIds.map(BigInt) }, createdBy: userId },
  });
  await cache.del("bible", `home-stats:${userId}`).catch(() => {});
  return { status: 200, message: "Read history deleted successfully" };
};

export const addFavorite = async (data, userId) => {
  const { bookName, chapter, verseNumber, verseNumbers } = data;
  if (!bookName || !chapter)
    return { status: 400, message: "bookName and chapter are required" };

  const verses = verseNumbers || (verseNumber ? [verseNumber] : []);
  if (verses.length === 0)
    return { status: 400, message: "verseNumber or verseNumbers is required" };

  const added = [];
  for (const v of verses) {
    try {
      // Upsert semantics: the (createdBy, bookName, chapter, verseNumber)
      // unique row is the source of truth, so a duplicate tap must be a no-op
      // success — never a thrown P2002 (which surfaced as an error toast on
      // the app when the same verse was favourited twice or double-tapped).
      const favorite = await prisma.favorite.upsert({
        where: {
          createdBy_bookName_chapter_verseNumber: {
            createdBy: userId,
            bookName,
            chapter: BigInt(chapter),
            verseNumber: BigInt(v),
          },
        },
        create: {
          bookName,
          chapter: BigInt(chapter),
          verseNumber: BigInt(v),
          createdBy: userId,
          createdOn: new Date(),
        },
        update: {
          updatedOn: new Date(),
        },
      });
      added.push({
        id: Number(favorite.id),
        bookName: favorite.bookName,
        chapter: Number(favorite.chapter),
        verseNumber: Number(favorite.verseNumber),
        createdBy: favorite.createdBy,
        createdOn: favorite.createdOn ? favorite.createdOn.toISOString() : null,
      });
    } catch (error) {
      if (error.code !== "P2002") throw error;
    }
  }

  return { status: 200, message: "Favorite added successfully", data: added };
};

export const getFavorites = async (data, userId) => {
  const { bookName, chapter, page = 1, pageSize = 20 } = data;
  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 20, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  const whereClause = { createdBy: userId };
  if (bookName) whereClause.bookName = bookName;
  if (chapter) whereClause.chapter = BigInt(chapter);

  const [favorites, totalCount] = await Promise.all([
    prisma.favorite.findMany({
      where: whereClause,
      skip: offset,
      take: pageSizeNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.favorite.count({ where: whereClause }),
  ]);

  const serialized = favorites.map((f) => ({
    id: Number(f.id),
    bookName: f.bookName,
    chapter: Number(f.chapter),
    verseNumber: Number(f.verseNumber),
    createdBy: f.createdBy,
    createdOn: f.createdOn ? f.createdOn.toISOString() : null,
  }));

  const totalPages = Math.ceil(totalCount / pageSizeNum);
  return {
    status: 200,
    message: "Favorites fetched successfully",
    data: {
      favorites: serialized,
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
    },
  };
};

export const deleteFavorite = async (data, userId) => {
  const { favoriteId } = data;
  if (!favoriteId) return { status: 400, message: "Favorite ID is required" };

  await prisma.favorite.delete({
    where: { id: BigInt(favoriteId), createdBy: userId },
  });
  return { status: 200, message: "Favorite deleted successfully" };
};

const parseTakeawaysValue = (value) => {
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        typeof item === "string" ? item.trim() : String(item ?? "").trim(),
      )
      .filter(Boolean);
  }

  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];

    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parseTakeawaysValue(parsed);
      }
    } catch {
      // Keep plain strings as a single takeaway entry.
    }

    return [trimmed];
  }

  return [];
};

const normalizeStudyMetadata = (studyMetadata) => {
  if (!studyMetadata) return studyMetadata;

  const normalized = { ...studyMetadata };
  if (Array.isArray(normalized.takeaways)) {
    normalized.takeaways = JSON.stringify(normalized.takeaways);
  } else if (
    typeof normalized.takeaways === "string" &&
    normalized.takeaways.trim()
  ) {
    try {
      const parsed = JSON.parse(normalized.takeaways);
      if (Array.isArray(parsed)) {
        normalized.takeaways = JSON.stringify(parsed);
      }
    } catch {
      // leave the raw string as-is for backwards compatibility
    }
  }

  return normalized;
};

const deserializeStudyMetadata = (studyMetadata) => {
  if (!studyMetadata) return studyMetadata;

  const normalized = { ...studyMetadata };
  if (typeof normalized.takeaways === "string") {
    const takeaways = parseTakeawaysValue(normalized.takeaways);
    normalized.takeaways = takeaways;
  }

  return normalized;
};

const withLegacyVerseExplanationFields = (resource) => {
  if (!resource) return resource;

  const next = { ...resource };
  const metadata = deserializeStudyMetadata(next.studyMetadata || {});
  const takeaways = Array.isArray(metadata?.takeaways)
    ? metadata.takeaways
    : parseTakeawaysValue(metadata?.takeaways);
  const learnMore = [
    metadata?.introduction,
    metadata?.finalThoughts,
    Array.isArray(takeaways) ? takeaways.join(" ") : "",
  ].find((value) => typeof value === "string" && value.trim());

  next.explanation = next.exegesis?.explanationText || next.explanation || "";
  next.application = next.exegesis?.applicationText || next.application || "";
  next.learnMore =
    typeof learnMore === "string"
      ? learnMore.replace(/\s+/g, " ").trim()
      : next.learnMore || "";
  next.finalThoughts = metadata?.finalThoughts || next.finalThoughts || "";
  next.takeaways = takeaways;
  next.studyMetadata = metadata;
  if (Array.isArray(next.wordStudies)) {
    next.wordStudies = next.wordStudies.map(word => {
      const strongsIds = parseStrongsIds(strongsText(word));
      // Keep the original field usable as display text, including for a phrase
      // with multiple IDs. Editorial notes are blank, not dictionary entries.
      return { ...word, strongsIds, strongsId: strongsIds.join("/") };
    });
  }

  return next;
};

const addVerseTextToStrongReferences = async (resource) => {
  const references = (resource?.wordStudies || []).flatMap((wordStudy) =>
    Array.isArray(wordStudy?.strongs?.verseReferences)
      ? wordStudy.strongs.verseReferences
      : [],
  );
  const keys = [
    ...new Map(
      references
        .filter((reference) => reference?.bookName && reference?.chapter && reference?.verse)
        .map((reference) => {
          const key = `${reference.translation || "BSB"}:${reference.bookName}:${reference.chapter}:${reference.verse}`;
          return [key, {
            key,
            translation: reference.translation || "BSB",
            bookName: reference.bookName,
            chapter: Number(reference.chapter),
            verse: Number(reference.verse),
          }];
        }),
    ).values(),
  ];

  if (keys.length === 0) return resource;

  const verses = await prisma.searchIndex.findMany({
    where: {
      OR: keys.map(({ translation, bookName, chapter, verse }) => ({
        translation,
        bookName,
        chapter,
        verse,
      })),
    },
    select: { translation: true, bookName: true, chapter: true, verse: true, verseText: true },
  });
  const verseWords = await prisma.verseWord.findMany({
    where: {
      OR: keys.map(({ translation, bookName, chapter, verse }) => ({
        translation,
        bookName,
        chapter: BigInt(chapter),
        verse: BigInt(verse),
      })),
    },
    select: { translation: true, bookName: true, chapter: true, verse: true, surfaceText: true },
    orderBy: { wordOrder: "asc" },
  });
  const verseTextByKey = new Map(
    verses.map((verse) => [
      `${verse.translation}:${verse.bookName}:${verse.chapter}:${verse.verse}`,
      verse.verseText,
    ]),
  );
  const verseWordsByKey = new Map();
  for (const word of verseWords) {
    const key = `${word.translation}:${word.bookName}:${word.chapter}:${word.verse}`;
    const words = verseWordsByKey.get(key) || [];
    words.push(word.surfaceText);
    verseWordsByKey.set(key, words);
  }

  return {
    ...resource,
    wordStudies: (resource.wordStudies || []).map((wordStudy) => ({
      ...wordStudy,
      strongs: wordStudy.strongs
        ? {
            ...wordStudy.strongs,
            verseReferences: Array.isArray(wordStudy.strongs.verseReferences)
              ? wordStudy.strongs.verseReferences.map((reference) => ({
                  ...reference,
                  verseText:
                    reference.verseText ||
                    verseTextByKey.get(
                      `${reference.translation || "BSB"}:${reference.bookName}:${reference.chapter}:${reference.verse}`,
                    ) ||
                    null,
                  verseWords:
                    verseWordsByKey.get(
                      `${reference.translation || "BSB"}:${reference.bookName}:${reference.chapter}:${reference.verse}`,
                    ) || [],
                }))
              : wordStudy.strongs.verseReferences,
          }
        : wordStudy.strongs,
    })),
  };
};

const addCrossReferenceDetailsToExplanation = async (resource) => {
  const entries = (resource?.wordStudies || []).map((wordStudy) => wordStudy?.strongs).filter(Boolean);
  const parsed = entries.flatMap((strongs) => {
    if (typeof strongs.crossReferences !== "string") return [];
    return strongs.crossReferences.split(/[;,]/).map((part) => {
      const match = part.trim().replace(/\.$/, "").match(/^((?:[1-3]\s)?[A-Za-z]+(?:\s+[A-Za-z]+)*)\s+(\d+):(\d+)$/);
      return match ? {
        reference: match[0],
        bookName: match[1],
        chapter: Number(match[2]),
        verse: Number(match[3]),
      } : null;
    }).filter(Boolean);
  });
  if (parsed.length === 0) return resource;

  const verses = await prisma.searchIndex.findMany({
    where: {
      OR: parsed.map((reference) => ({
        translation: resource.bibleVersion || "BSB",
        bookName: reference.bookName,
        chapter: reference.chapter,
        verse: reference.verse,
      })),
    },
    select: { bookName: true, chapter: true, verse: true, verseText: true },
  });
  const verseWords = await prisma.verseWord.findMany({
    where: {
      OR: parsed.map((reference) => ({
        translation: resource.bibleVersion || "BSB",
        bookName: reference.bookName,
        chapter: BigInt(reference.chapter),
        verse: BigInt(reference.verse),
      })),
    },
    select: { bookName: true, chapter: true, verse: true, surfaceText: true, wordOrder: true },
    orderBy: { wordOrder: "asc" },
  });
  const textByKey = new Map(verses.map((verse) => [
    `${verse.bookName}:${verse.chapter}:${verse.verse}`,
    verse.verseText,
  ]));
  const wordsByKey = new Map();
  for (const word of verseWords) {
    const key = `${word.bookName}:${word.chapter}:${word.verse}`;
    const words = wordsByKey.get(key) || [];
    words.push(word.surfaceText);
    wordsByKey.set(key, words);
  }

  return {
    ...resource,
    wordStudies: resource.wordStudies.map((wordStudy) => ({
      ...wordStudy,
      strongs: wordStudy.strongs ? {
        ...wordStudy.strongs,
        crossReferenceDetails: typeof wordStudy.strongs.crossReferences === "string"
          ? wordStudy.strongs.crossReferences.split(/[;,]/).map((part) => {
              const match = part.trim().replace(/\.$/, "").match(/^((?:[1-3]\s)?[A-Za-z]+(?:\s+[A-Za-z]+)*)\s+(\d+):(\d+)$/);
              if (!match) return null;
              const reference = match[0];
              return {
                reference,
                bookName: match[1],
                chapter: Number(match[2]),
                verse: Number(match[3]),
                translation: resource.bibleVersion || "BSB",
                verseText: textByKey.get(`${match[1]}:${match[2]}:${match[3]}`) || null,
                verseWords: wordsByKey.get(`${match[1]}:${match[2]}:${match[3]}`) || [],
              };
            }).filter(Boolean)
          : [],
      } : wordStudy.strongs,
    })),
  };
};

const verseExplanationCacheKey = (bookName, chapter, verseNumber) =>
  `explanation-detailed:v4:${bookName}:${chapter}:${verseNumber}`;

const dailyTranslationInFlight = new Map();

/**
 * In-process fallback for the Redis-backed translation cache.
 *
 * Redis is the intended store, but it is optional infrastructure: without it
 * `cache.get` always misses and every request would re-translate the same
 * daily content. This map keeps recent translations for the lifetime of the
 * process so a single backend instance still avoids repeat work.
 */
const DAILY_TRANSLATION_MEMORY_MAX = 200;
const dailyTranslationMemory = new Map();

const readDailyTranslationMemory = (cacheKey) => {
  const entry = dailyTranslationMemory.get(cacheKey);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    dailyTranslationMemory.delete(cacheKey);
    return null;
  }
  // Refresh LRU position.
  dailyTranslationMemory.delete(cacheKey);
  dailyTranslationMemory.set(cacheKey, entry);
  return entry.value;
};

const writeDailyTranslationMemory = (cacheKey, value, ttlSeconds) => {
  if (dailyTranslationMemory.has(cacheKey)) {
    dailyTranslationMemory.delete(cacheKey);
  }
  while (dailyTranslationMemory.size >= DAILY_TRANSLATION_MEMORY_MAX) {
    dailyTranslationMemory.delete(dailyTranslationMemory.keys().next().value);
  }
  dailyTranslationMemory.set(cacheKey, {
    value,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
};

const dailyTranslationSourceKey = (record) => {
  const updated = record?.updatedOn || record?.displayDate || "unknown";
  const timestamp = new Date(updated).getTime();
  return `${record?.id ?? "unknown"}:${Number.isFinite(timestamp) ? timestamp : "unknown"}`;
};

/**
 * Return the daily content translated into `language`.
 *
 * The previous behaviour translated in the background and always answered
 * with English (`contentLanguage: "en"`). That made the app translate the
 * same content a second time on the client for every fresh language, and —
 * because the cache is only a real cache when Redis is reachable — it
 * repeated that cost on every request.
 *
 * Now the translation is awaited within the shared time budget, so the
 * response is already in the requested language and the app can skip its
 * own translation pass. A failed or over-budget translation still returns
 * canonical English, correctly marked as English, so the app knows it has
 * to translate the payload itself.
 */
const getCachedDailyTranslationOrWarm = async ({
  cacheKey,
  sourceResult,
  language,
  translate,
}) => {
  const cached = await cache.get("bible", cacheKey);
  if (cached) return cached;

  const inMemory = readDailyTranslationMemory(cacheKey);
  if (inMemory) return inMemory;

  if (!dailyTranslationInFlight.has(cacheKey)) {
    const operation = (async () => {
      const translated = {
        ...sourceResult,
        data: await translate(sourceResult.data, language, {
          throwOnFailure: true,
        }),
      };
      writeDailyTranslationMemory(cacheKey, translated, 1800);
      await cache.set("bible", cacheKey, translated, 1800);
    })()
      .catch(() => {})
      .finally(() => dailyTranslationInFlight.delete(cacheKey));
    dailyTranslationInFlight.set(cacheKey, operation);
  }

  // Do not hold the content API behind a cold translation provider. Give a
  // warm/in-flight result a short head start; unfinished work still populates
  // the caches and is deduplicated with client fallback at the provider layer.
  let timer;
  try {
    await Promise.race([
      dailyTranslationInFlight.get(cacheKey),
      new Promise(resolve => { timer = setTimeout(resolve, 300); }),
    ]);
  } finally {
    clearTimeout(timer);
  }

  const warm =
    (await cache.get("bible", cacheKey)) || readDailyTranslationMemory(cacheKey);
  if (warm) return warm;

  // Translation failed or exceeded its budget: serve canonical English, but
  // say so, so the app can translate the payload itself.
  return {
    ...sourceResult,
    data: withContentLanguage(sourceResult.data, SOURCE_LANGUAGE),
  };
};

export const getVerseExplanationForEdit = async (data = {}) => {
  let where;
  if (data.id != null) {
    const id = String(data.id);
    if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
      return { status: 400, message: "A valid explanation ID is required" };
    }
    where = { id: BigInt(id) };
  } else {
    const { bookName, chapter, verseNumber } = data;
    if (typeof bookName !== "string" || !bookName.trim() ||
        ![chapter, verseNumber].every(value => Number.isSafeInteger(value) && value > 0)) {
      return { status: 400, message: "A valid verse reference is required" };
    }
    where = { bookName_chapter_verseNumber: { bookName, chapter: BigInt(chapter), verseNumber: BigInt(verseNumber) } };
  }

  // Read the canonical record directly by ID or reference. Editor reads
  // do not need translation or additional scripture/dictionary requests.
  const record = await sharedStudy().verseExplanation.findUnique({
    where,
    include: {
      exegesis: true,
      studyMetadata: true,
      wordStudies: { orderBy: { sortOrder: "asc" } },
      practicalApps: { orderBy: { sortOrder: "asc" } },
      crossReferences: { orderBy: { sortOrder: "asc" } },
      themes: { orderBy: { sortOrder: "asc" } },
    },
  });
  if (!record) return { status: 404, message: "Verse explanation not found" };
  return {
    status: 200, message: "Verse explanation fetched successfully",
    data: withLegacyVerseExplanationFields(serializeBigInt(record)),
  };
};

export const getVerseExplanation = async (data) => {
  const { bookName: requestedBook, chapter, verseNumber, lang = "en" } = data;
  const target = normalizeLanguage(lang);

  if (!requestedBook || !chapter || !verseNumber)
    return {
      status: 400,
      message: "bookName, chapter, and verseNumber are required",
    };

  const loadStudy = bookName => cache.getOrSet(
    "bible",
    verseExplanationCacheKey(bookName, chapter, verseNumber),
    async () => {
      return sharedStudy().verseExplanation.findUnique({
        where: {
          bookName_chapter_verseNumber: {
            bookName,
            chapter: BigInt(chapter),
            verseNumber: BigInt(verseNumber),
          },
        },
        include: {
          exegesis: true,
          studyMetadata: true,
          wordStudies: {
            orderBy: { sortOrder: "asc" },
            include: {
              strongs: {
                select: {
                  strongsId: true,
                  originalWord: true,
                  transliteration: true,
                  pronunciation: true,
                  shortDefinition: true,
                  fullDefinition: true,
                  language: true,
                  usageCount: true,
                  partOfSpeech: true,
                  grammaticalCase: true,
                  gender: true,
                  number: true,
                  crossReferences: true,
                  adminExplanation: true,
                  verseReferences: true,
                },
              },
            },
          },
          practicalApps: { orderBy: { sortOrder: "asc" } },
          crossReferences: { orderBy: { sortOrder: "asc" } },
          themes: { orderBy: { sortOrder: "asc" } },
        },
      });
    },
    86400,
  );

  const bookName = canonicalBook(requestedBook) || requestedBook;
  let record = await loadStudy(bookName);
  // Older imports used the singular spelling. Keep each stored key cached
  // separately so saving an editor's original record still invalidates it.
  if (!record && bookName === "Psalms") record = await loadStudy("Psalm");
  else if (!record && requestedBook !== bookName) record = await loadStudy(requestedBook);

  if (!record) return { status: 404, message: "Verse explanation not found" };

  let study = withLegacyVerseExplanationFields(serializeBigInt(record));
  study.bookName = bookName;
  const requestedEdition = data.bibleVersion ?? data.translationId ?? data.versionId;
  const nkjv = isNkjv(requestedEdition);
  const reader = readerEdition(nkjv ? "NKJV" : requestedEdition, getVerses);
  if (nkjv && !hasNkjv()) return { status: 503, message: "NKJV Scripture is unavailable" };
  if (nkjv && !isNkjv(study.bibleVersion)) {
    const generated = await generateNkjvStudy(study, getVerses);
    if (!generated) return { status: 404, message: "NKJV explanation unavailable for this passage" };
    study = generated;
  }
  // Generated references already came from the edition XML, including
  // dictionary citations. The search index may only have Berean text.
  let serialized = study;
  if (!study.generation && reader.id) {
    const verseText = await reader.passage(study);
    if (!verseText) return { status: 404, message: "Selected passage unavailable" };
    const wordStudies = await Promise.all(study.wordStudies.map(async row => {
      const mapped = await reader.word(row, study, row.strongsId);
      return row.strongs ? { ...mapped, strongs: await reader.entry(row.strongs) } : mapped;
    }));
    serialized = { ...study, sourceBibleVersion: study.bibleVersion, bibleVersion: reader.id, verseText,
      wordStudies, crossReferences: await reader.references(study.crossReferences || []) };
  } else if (!study.generation) {
    serialized = await addCrossReferenceDetailsToExplanation(await addVerseTextToStrongReferences(study));
  }
  serialized.wordStudies = serialized.wordStudies.map(withOriginalStudyHeadword);

  if (target.toLowerCase() !== "en") {
    const wordStudies = serialized.wordStudies;
    const glossOptions = { ...WORD_STUDY_GLOSS_OPTIONS, throwOnFailure: false };
    const glosses = wordStudies.map(study => study.surfaceTextGloss || "");
    const inputs = wordStudies.map((study, index) => glosses[index]
      ? wordStudyGlossInput(glosses[index], study.customDefinition) : "");
    const translateGlosses = async () => {
      if (!glosses.some(Boolean)) return glosses;
      const contextual = await translateMany(inputs, target, glossOptions).catch(() => []);
      const translated = glosses.map((gloss, index) => gloss
        ? translatedWordStudyGloss(contextual[index], gloss, inputs[index] !== gloss) : "");
      const missing = glosses.map((gloss, index) => gloss && !translated[index] && inputs[index] !== gloss ? gloss : "");
      if (!missing.some(Boolean)) return translated;
      const fallback = await translateMany(missing, target, glossOptions).catch(() => []);
      return translated.map((text, index) => text || (missing[index]
        ? translatedWordStudyGloss(fallback[index], missing[index], false) : ""));
    };
    // Recursive translation for structured content
    const translateDeep = async (obj) => {
      if (typeof obj === "string") return translateLongText(obj, target);
      if (Array.isArray(obj)) {
        return Promise.all(obj.map((item) => translateDeep(item)));
      }
      if (obj !== null && typeof obj === "object") {
        const newObj = {};
        for (const key in obj) {
          newObj[key] = await translateDeep(obj[key]);
        }
        return newObj;
      }
      return obj;
    };

    // We only translate the user-facing content fields
    const [translatedGlosses, translatedContent] = await Promise.all([translateGlosses(), translateDeep({
      exegesis: serialized.exegesis,
      studyMetadata: serialized.studyMetadata,
      wordStudies: wordStudies.map((ws) => ({
        customDefinition: ws.customDefinition,
      })),
      practicalApps: serialized.practicalApps.map((pa) => ({
        applicationText: pa.applicationText,
      })),
      crossReferences: serialized.crossReferences.map((cr) => ({
        ...(!reader.id && { referenceText: cr.referenceText }),
        commentary: cr.commentary,
      })),
      themes: serialized.themes.map((t) => ({
        themeName: t.themeName,
      })),
    })]);

    // Merge translated parts back into serialized record
    serialized.exegesis = {
      ...serialized.exegesis,
      ...translatedContent.exegesis,
    };
    serialized.studyMetadata = {
      ...serialized.studyMetadata,
      ...translatedContent.studyMetadata,
    };
    serialized.wordStudies = wordStudies.map((ws, i) => ({
      ...withWordStudyDisplay(ws, translatedGlosses[i]),
      ...translatedContent.wordStudies[i],
    }));
    serialized.practicalApps = serialized.practicalApps.map((pa, i) => ({
      ...pa,
      ...translatedContent.practicalApps[i],
    }));
    serialized.crossReferences = serialized.crossReferences.map((cr, i) => ({
      ...cr,
      ...translatedContent.crossReferences[i],
    }));
    serialized.themes = serialized.themes.map((t, i) => ({
      ...t,
      ...translatedContent.themes[i],
    }));
  }

  return {
    status: 200,
    message: "Verse explanation fetched successfully",
    data: withLegacyVerseExplanationFields(serialized),
  };
};

export const addVerseExplanation = async (data, userId) => {
  const referenceOnly = data.referenceOnly === true;
  if (referenceOnly && !data.id) return { status: 400, message: 'An explanation ID is required to change its reference.' };
  if (!validVerseRange(data.verseNumber, data.verseEnd)) return { status: 400, message: 'Invalid verse range' };
  if (!referenceOnly && (data.crossReferences || []).some(cr => !cr.bookName || !Number.isInteger(Number(cr.chapter)) || Number(cr.chapter) < 1 || !validVerseRange(cr.verseNumber, cr.verseEnd))) {
    return { status: 400, message: 'Complete each cross-reference passage or remove its empty row.' };
  }
  const {
    bookName,
    chapter,
    verseNumber,
    bibleVersion,
    exegesis: incomingExegesis,
    studyMetadata: incomingStudyMetadata,
    wordStudies,
    practicalApps,
    crossReferences,
    themes,
    id,
    explanation,
    application,
    learnMore,
    finalThoughts,
    takeaways,
    sharedStudyVersion,
    expectedVersion,
  } = data;

  const exegesis =
    incomingExegesis ||
    (explanation || application
      ? {
          explanationText: explanation || "",
          applicationText: application || "",
        }
      : undefined);

  const studyMetadata =
    incomingStudyMetadata ||
    (learnMore || finalThoughts || takeaways
      ? {
          introduction: learnMore || "",
          backgroundAuthor: "",
          backgroundBook: "",
          backgroundContext: "",
          finalThoughts: finalThoughts || "",
          takeaways: takeaways || [],
        }
      : undefined);

  if (!bookName || !chapter || !verseNumber)
    return {
      status: 400,
      message: "bookName, chapter, and verseNumber are required",
    };

  const sortOrder = canonicalBookIndex(bookName);
  if (!referenceOnly && wordStudies != null && (!Array.isArray(wordStudies) || wordStudies.some(row => !row || typeof row !== "object" || Array.isArray(row)))) {
    return { status: 400, message: "Word studies must be an array of study rows" };
  }
  const submittedWordStudies = (referenceOnly ? [] : wordStudies || []).map((row, index) => ({
    ...row, sortOrder: row.sortOrder ?? index,
  }));
  const wordStudyIds = submittedWordStudies.map(row => {
    const text = strongsText(row);
    return { text, ids: parseStrongsIds(text) };
  });
  const invalidWordIndex = wordStudyIds.findIndex(({ text, ids }) => text && (!ids.length || hasInvalidStrongsIds(text)));
  if (invalidWordIndex !== -1) {
    return { status: 400, message: `Word study ${invalidWordIndex + 1}: invalid Strong's ID` };
  }

  const includeLegacyContent = {
    exegesis: true,
    studyMetadata: true,
    wordStudies: { orderBy: { sortOrder: "asc" } },
    practicalApps: { orderBy: { sortOrder: "asc" } },
    crossReferences: { orderBy: { sortOrder: "asc" } },
    themes: { orderBy: { sortOrder: "asc" } },
  };
  const changedFields = (row, fields) => Object.fromEntries(Object.entries(fields)
    .filter(([key, value]) => value !== undefined && (row?.[key] ?? null) !== (value ?? null)));
  try {
    let previousReference;
    // Legacy rows and the shared study must commit together. Moving a rich
    // explanation can exceed Prisma's default five seconds over a remote DB.
    const result = await timeDependency("save_transaction", () => prisma.$transaction(async (tx) => {
      // 1. Handle Root
      const savedAt = new Date();
      let root;
      let contentChanged = false;
      if (id) {
        previousReference = await tx.verseExplanation.findUnique({
          where: { id: BigInt(id) },
          select: { bookName: true, chapter: true, verseNumber: true, verseEnd: true, bibleVersion: true, sortOrder: true, updatedOn: true },
        });
        root = await tx.verseExplanation.update({
          where: { id: BigInt(id), ...(previousReference?.updatedOn !== undefined ? { updatedOn: previousReference.updatedOn } : {}) },
          data: {
            ...changedFields(previousReference, {
              bookName, chapter: BigInt(chapter), verseNumber: BigInt(verseNumber),
              bibleVersion: referenceOnly ? undefined : bibleVersion, ...verseEndData(data.verseEnd), sortOrder,
            }),
            updatedBy: userId,
            updatedOn: savedAt,
          },
          include: includeLegacyContent,
        });
      } else {
        const create = {
          bookName,
          chapter: BigInt(chapter),
          verseNumber: BigInt(verseNumber),
          bibleVersion,
          ...verseEndData(data.verseEnd),
          sortOrder,
          createdBy: userId,
          createdOn: savedAt,
          updatedOn: savedAt,
        };
        root = data.createOnly === true ? await tx.verseExplanation.create({ data: create }) : await tx.verseExplanation.upsert({
          where: {
            bookName_chapter_verseNumber: {
              bookName,
              chapter: BigInt(chapter),
              verseNumber: BigInt(verseNumber),
            },
          },
          update: { bibleVersion, ...verseEndData(data.verseEnd), sortOrder, updatedBy: userId, updatedOn: savedAt },
          create,
          include: includeLegacyContent,
        });
      }

      if (referenceOnly) {
        const savedStudy = await writeStudy(tx, "explanation", root, {
          referenceOnly: true,
          returnStudySnapshot: true,
          allowSharedEdit: root.sharedStudyId != null,
          expectedVersion: (sharedStudyVersion ?? expectedVersion) == null ? undefined : Number(sharedStudyVersion ?? expectedVersion),
        });
        if (savedStudy?.snapshot) return projectStudy("explanation", { ...root, sharedStudyId: savedStudy.id }, savedStudy.snapshot);
        return savedStudy ? hydrateStudies(tx, "explanation", { ...root, sharedStudyId: savedStudy.id }) : root;
      }

      const saveDetail = async (table, current, fields) => {
        if (!fields) return;
        const patch = changedFields(current, fields);
        if (current && !Object.keys(patch).length) return;
        contentChanged = true;
        await table.upsert({
          where: { explanationId: root.id },
          update: patch,
          create: { explanationId: root.id, ...fields },
        });
      };
      await saveDetail(tx.verseExegesis, root.exegesis, exegesis && {
        explanationText: exegesis.explanationText, applicationText: exegesis.applicationText,
      });
      await saveDetail(tx.verseStudyMetadata, root.studyMetadata, studyMetadata && normalizeStudyMetadata(studyMetadata));

      const saveRows = async (model, current, rows) => {
        const table = tx[model];
        const { create, update, remove } = planRowPatch(current ?? [], rows, row => row);
        if (!create.length && !update.length && !remove.length) return;
        contentChanged = true;
        if (remove.length) await table.deleteMany({ where: { id: { in: remove.map(row => row.id) } } });
        await updateExplanationChildren(tx, model, root.id, update);
        if (create.length) await table.createMany({ data: create.map(row => ({ explanationId: root.id, ...row })) });
      };
      let preparedWordStudies = [];
      if (submittedWordStudies.length) {
        // The legacy column holds only one dictionary foreign key. The shared
        // study below keeps every submitted ID, even if the dictionary lacks it.
        const inputStrongIds = Array.from(
          new Set(wordStudyIds.flatMap(({ ids }) => ids.length === 1 ? ids : [])),
        );

        // A foreign key already present on a legacy row proves the
        // dictionary entry exists; only look up unfamiliar IDs. Identifiers
        // are canonical (H430) while dictionary rows keep zero padding
        // (H0430), so resolve aliases and keep the dictionary's actual key
        // for the legacy foreign key.
        const dictionaryIds = new Map();
        for (const row of root.wordStudies || []) {
          if (row.strongsId) dictionaryIds.set(strongsKey(row.strongsId), row.strongsId);
        }
        const unknownIds = inputStrongIds.filter(id => !dictionaryIds.has(id));
        if (unknownIds.length) {
          const aliases = [...new Set(unknownIds.flatMap(strongsAliases))];
          const existing = await tx.strongsDictionary.findMany({
            where: { strongsId: { in: aliases } },
            select: { strongsId: true },
          });
          for (const { strongsId } of existing) {
            const key = strongsKey(strongsId);
            if (!dictionaryIds.has(key)) dictionaryIds.set(key, strongsId);
          }
        }

        preparedWordStudies = submittedWordStudies.map((ws, i) => {
          const { ids } = wordStudyIds[i];
          return {
            strongsId: ids.length === 1 ? dictionaryIds.get(ids[0]) ?? null : null,
            surfaceText: ws.surfaceText,
            customDefinition: ws.customDefinition,
            sortOrder: ws.sortOrder,
          };
        });
      }
      await saveRows("verseWordStudyEntry", root.wordStudies, preparedWordStudies);
      await saveRows("versePracticalApplication", root.practicalApps, (practicalApps || []).map((pa, i) => ({
        applicationText: pa.applicationText,
        sortOrder: pa.sortOrder ?? i,
      })));
      await saveRows("verseCrossReference", root.crossReferences, (crossReferences || []).map((cr, i) => ({
        bookName: cr.bookName,
        chapter: BigInt(cr.chapter),
        verseNumber: BigInt(cr.verseNumber),
        ...verseEndData(cr.verseEnd),
        referenceText: cr.referenceText,
        commentary: cr.commentary,
        sortOrder: cr.sortOrder ?? i,
      })));
      await saveRows("verseTheme", root.themes, (themes || []).map((t, i) => ({
        themeName: t.themeName,
        sortOrder: t.sortOrder ?? i,
      })));

      // A reference-only correction keeps the original child rows and does
      // not need a second relational read to build the shared-study input.
      const complete = !contentChanged ? root : await tx.verseExplanation.findUnique({
        where: { id: root.id },
        include: includeLegacyContent,
      });
      const expectedSharedVersion = sharedStudyVersion ?? expectedVersion;
      const savedStudy = await writeStudy(tx, "explanation", {
        ...complete,
        wordStudies: submittedWordStudies.sort((a, b) => a.sortOrder - b.sortOrder),
      }, {
        allowSharedEdit: root.sharedStudyId != null,
        returnStudySnapshot: true,
        expectedVersion:
          expectedSharedVersion == null
            ? undefined
            : Number(expectedSharedVersion),
      });

      if (savedStudy?.snapshot) return projectStudy("explanation", { ...complete, sharedStudyId: savedStudy.id }, savedStudy.snapshot);
      return savedStudy
        ? hydrateStudies(tx, "explanation", { ...complete, sharedStudyId: savedStudy.id })
        : complete;
    }, { timeout: 30000 }));

    const references = new Map();
    for (const ref of [{ bookName, chapter, verseNumber }, previousReference]) {
      if (ref?.bookName) references.set(`${ref.bookName}:${ref.chapter}:${ref.verseNumber}`, ref);
    }
    await timeDependency("invalidation", () => Promise.all([
      invalidateVerseExplanationLists(),
      ...Array.from(references, ([key, ref]) => [
        cache.del("bible", verseExplanationCacheKey(ref.bookName, ref.chapter, ref.verseNumber)),
        cache.del("verse-resources", key),
        cache.del("verse-resources-counts", key),
      ]).flat(),
    ]));

    const serializedResult = withLegacyVerseExplanationFields(
      serializeBigInt(result),
    );

    return {
      status: 200,
      message: id
        ? "Verse explanation updated successfully"
        : "Verse explanation added successfully",
      data: serializedResult,
    };
  } catch (error) {
    if (error.code === "P2025" && id) {
      return { status: 409, message: "This explanation changed or was removed. Reload it before saving." };
    }
    if (error.code === "P2028") {
      console.error("Verse explanation save transaction did not complete:", error);
      return { status: 503, message: "Saving the explanation took too long. Your changes are still in the editor. Please try saving again." };
    }
    if (error.code === "P2002" && (id || data.createOnly === true)) {
      return { status: 409, message: "This verse already has an explanation. Reload the selected verse before saving." };
    }
    if (error instanceof SharedStudyError) {
      return {
        status: error.status,
        message: error.message,
        data: { issues: error.issues },
      };
    }
    console.error("Error in addVerseExplanation transaction:", error);
    return {
      status: 500,
      message: "Internal server error during save: " + error.message,
    };
  }
};

// The admin verse explanation card shows who created each record. `createdBy`
// is the editor's user id, but older shared-study records have no creator, so
// fall back to the last updater's name. Resolves names in one batched lookup.
const resolveVerseExplanationCreatorNames = async (explanations) => {
  const ids = new Set(
    (explanations || []).flatMap((item) =>
      [item?.createdBy, item?.updatedBy].filter(Boolean),
    ),
  );
  const users = ids.size
    ? await prisma.systemUser.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, firstName: true, lastName: true, username: true },
      })
    : [];
  const byId = new Map(users.map((user) => [user.id, user]));
  const nameOf = (id) => {
    const user = id ? byId.get(id) : undefined;
    if (!user) return null;
    return (
      `${user.firstName || ""} ${user.lastName || ""}`.trim() ||
      user.username ||
      null
    );
  };
  for (const item of explanations || []) {
    item.creatorName = nameOf(item?.createdBy) || nameOf(item?.updatedBy) || null;
  }
};

// List cards only render these fields. Hydrated study internals (wordStudies,
// crossReferences, themes, full exegesis/studyMetadata documents, ...) are
// deliberately dropped so the list response stays small and quick to render.
const VERSE_EXPLANATION_LIST_FIELDS = [
  "id",
  "bookName",
  "chapter",
  "verseNumber",
  "verseEnd",
  "bibleVersion",
  "sortOrder",
  "promptIds",
  "createdOn",
  "updatedOn",
  "studyCreatedOn",
  "creatorName",
  "explanation",
  "learnMore",
];

const toVerseExplanationListItem = (item) => {
  if (!item) return item;
  const listItem = Object.fromEntries(
    VERSE_EXPLANATION_LIST_FIELDS.filter((key) => key in item).map((key) => [
      key,
      item[key],
    ]),
  );
  if (item.preview) listItem.preview = item.preview;
  if (item.source) listItem.source = toVerseExplanationListItem(item.source);
  return listItem;
};

// Cards show user names while the rows only carry ids. Resolve display names
// to ids so filters can match whoever created or last updated the record.
const findUserIdsByDisplayName = async (value) => {
  const query = String(value || "").trim();
  if (!query) return [];
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const candidates = await prisma.systemUser.findMany({
    where: {
      OR: tokens.flatMap((token) => [
        { firstName: { contains: token, mode: "insensitive" } },
        { lastName: { contains: token, mode: "insensitive" } },
        { username: { contains: token, mode: "insensitive" } },
      ]),
    },
    select: { id: true, firstName: true, lastName: true, username: true },
  });
  return candidates
    .filter((user) => {
      const name = `${user.firstName || ""} ${user.lastName || ""} ${user.username || ""}`.toLowerCase();
      return tokens.every((token) => name.includes(token));
    })
    .map((user) => user.id);
};

// Most recent activity wins: an update counts as newer than the creation.
const latestActivityTime = (item) => {
  const time = (value) => {
    if (!value) return 0;
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? 0 : parsed;
  };
  return Math.max(time(item?.createdOn), time(item?.updatedOn)) || time(item?.studyCreatedOn);
};

function readExplanationCursor(value) {
  if (typeof value !== "string" || !/^[\w-]{1,512}$/.test(value)) return null;
  try {
    const { activity, bookName, chapter, verseNumber, id } = JSON.parse(Buffer.from(value, "base64url").toString());
    if (typeof bookName !== "string" || !bookName || bookName.length > 100 ||
        ![chapter, verseNumber, id].every(number => typeof number === "string" &&
          /^\d{1,19}$/.test(number) && BigInt(number) <= 9223372036854775807n) ||
        (activity !== null && (typeof activity !== "string" || new Date(activity).toISOString() !== activity))) {
      return null;
    }
    return { activity, bookName, chapter, verseNumber, id };
  } catch {
    return null;
  }
}

function writeExplanationCursor(row) {
  return Buffer.from(JSON.stringify({
    activity: row.activity?.toISOString() ?? null,
    bookName: row.bookName,
    chapter: String(row.chapter),
    verseNumber: String(row.verseNumber),
    id: String(row.id),
  })).toString("base64url");
}

export const getAllVersesExplanation = async (data = {}, { publicList = false, compactList = false } = {}) => {
  const text = (value) => String(value ?? "").trim();
  const chapter = Number(data.chapter);
  const verse = Number(data.verseNumber);
  const version = compactList ? text(data.bibleVersion) : "";
  const page = parseInt(data.page, 10);
  const cursorPagination = data.listPreview === true && data.cursorPagination === true;
  const cursor = cursorPagination && data.cursor != null ? readExplanationCursor(data.cursor) : null;
  if (cursorPagination && data.cursor != null && !cursor) {
    return { status: 400, message: "Invalid verse explanation cursor" };
  }
  return cachedVerseExplanationList({
    pageNum: Number.isSafeInteger(page) ? Math.max(1, Math.min(page, 2147483647)) : 1,
    pageSizeNum: Math.max(1, Math.min(parseInt(data.pageSize, 10) || 20, 50)),
    bookName: text(data.bookName),
    chapter: Number.isInteger(chapter) && chapter > 0 ? chapter : null,
    search: text(data.search),
    creatorName: publicList ? "" : text(data.creatorName),
    lang: normalizeLanguage(data.lang || "en"),
    includeSource: !publicList && !compactList && Boolean(data.includeSource),
    publicList,
    compactList,
    allowSourceFallback: compactList && data.allowSourceFallback === true,
    versions: !version ? [] : /^(BSB|Berean)$/i.test(version) ? ["BSB", "Berean"]
      : isNkjv(version) ? ["NKJV", "NKJ", "EnglishNKJBible"] : [version],
    verse: compactList && Number.isSafeInteger(verse) && verse > 0 ? verse : null,
    listPreview: compactList || data.listPreview === true,
    cursorPagination,
    cursor,
  }, loadVerseExplanationPage);
};

async function loadVerseExplanationPage(options) {
  const {
    pageNum, pageSizeNum, bookName, chapter, search, creatorName, lang, includeSource, listPreview, cursorPagination, cursor, publicList, compactList,
  } = options;
  const offset = cursorPagination ? 0 : (pageNum - 1) * pageSizeNum;

  const whereClause = {};
  if (bookName) whereClause.bookName = bookName;
  if (chapter !== null) whereClause.chapter = chapter;
  if (options.verse !== null) {
    whereClause.AND = [{ OR: [
      { verseNumber: options.verse },
      { verseNumber: { lt: options.verse }, verseEnd: { gte: options.verse } },
    ] }];
  }

  const q = search && String(search).trim();
  if (q || (creatorName && String(creatorName).trim())) {
    // The generic search also matches the names shown on the cards.
    const searchUserIds = q && !publicList ? await findUserIdsByDisplayName(q) : [];
    const searchOr = [
      ...(q
        ? [
            { bookName: { contains: q, mode: "insensitive" } },
            { bibleVersion: { contains: q, mode: "insensitive" } },
            { exegesis: { explanationText: { contains: q, mode: "insensitive" } } },
          ]
        : []),
      ...(searchUserIds.length
        ? [
            { createdBy: { in: searchUserIds } },
            { updatedBy: { in: searchUserIds } },
          ]
        : []),
    ];
    if (searchOr.length) whereClause.OR = searchOr;

    // A dedicated name filter is an additional constraint, not an alternative.
    if (creatorName && String(creatorName).trim()) {
      const ids = await findUserIdsByDisplayName(creatorName);
      whereClause.AND = [
        ...(whereClause.AND || []),
        { OR: [{ createdBy: { in: ids } }, { updatedBy: { in: ids } }] },
      ];
    }
  }

  const useIndexedBrowse = listPreview && Object.keys(whereClause).length === 0;
  if (options.versions.length) whereClause.bibleVersion = { in: options.versions, mode: "insensitive" };
  const limit = cursorPagination ? pageSizeNum + 1 : pageSizeNum;
  const [candidates, totalCount] = useIndexedBrowse
    ? await browseVerseExplanationPage(offset, limit, cursor, options.versions)
    : await rankFilteredExplanations(whereClause, offset, limit, cursor);
  const explanations = candidates.slice(0, pageSizeNum);

  const pageContent = explanations.length ? await prisma.verseExplanation.findMany({
    where: { id: { in: explanations.map(row => row.id) } },
    select: {
      id: true, bookName: true, chapter: true, verseNumber: true, verseEnd: true,
      bibleVersion: true, sortOrder: true, createdBy: true, createdOn: true, updatedBy: true, updatedOn: true,
      exegesis: { select: { explanationText: true, ...(!compactList && { applicationText: true }) } },
      studyMetadata: { select: { introduction: true, finalThoughts: true, takeaways: true } },
      sharedStudy: { select: {
        explanation: true, ...(!compactList && { application: true }), introduction: true, finalThoughts: true,
        takeaways: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }], select: { text: true } },
      } },
    },
  }) : [];
  const contentById = new Map(pageContent.map(row => [row.id, row]));
  const items = explanations.flatMap(row => {
    const content = contentById.get(row.id);
    if (!content) return []; // Deleted while this page was loading.
    const { exegesis, studyMetadata, sharedStudy, ...root } = content;
    return [{
      ...root,
      ...(row.studyCreatedOn ? { studyCreatedOn: row.studyCreatedOn } : {}),
      exegesis: sharedStudy ? { explanationText: sharedStudy.explanation, applicationText: sharedStudy.application } : exegesis,
      studyMetadata: sharedStudy ? {
        introduction: sharedStudy.introduction, finalThoughts: sharedStudy.finalThoughts,
        takeaways: sharedStudy.takeaways?.map(item => item.text) ?? [],
      } : studyMetadata,
    }];
  });

  const serialized = serializeBigInt({
    explanations: items,
    totalCount,
    page: pageNum,
    pageSize: pageSizeNum,
    totalPages: Math.ceil(totalCount / pageSizeNum),
    ...(cursorPagination && {
      nextCursor: candidates.length > pageSizeNum ? writeExplanationCursor(explanations.at(-1)) : null,
    }),
  });
  return localizeVerseExplanationPage(serialized, {
    lang, includeSource, listPreview, publicList, compactList, allowSourceFallback: options.allowSourceFallback,
  });
}

function compareExplanationRows(a, b) {
  const compareBigInt = (left, right) => left < right ? -1 : left > right ? 1 : 0;
  const byActivity = (b.activity?.getTime() ?? -Infinity) - (a.activity?.getTime() ?? -Infinity);
  return byActivity ||
    a.bookName.localeCompare(b.bookName) ||
    compareBigInt(a.chapter, b.chapter) ||
    compareBigInt(a.verseNumber, b.verseNumber) ||
    compareBigInt(a.id, b.id);
}

async function rankFilteredExplanations(whereClause, offset, pageSizeNum, cursor) {
  // Rank inexpensive metadata before reading any editorial text or resolving users.
  const matchedRows = await prisma.verseExplanation.findMany({
    where: whereClause,
    select: {
      id: true,
      bookName: true,
      chapter: true,
      verseNumber: true,
      createdOn: true,
      updatedOn: true,
      sharedStudy: { select: { createdOn: true } },
    },
  });
  const totalCount = matchedRows.length;
  const boundary = cursor && {
    bookName: cursor.bookName,
    activity: cursor.activity && new Date(cursor.activity),
    chapter: BigInt(cursor.chapter),
    verseNumber: BigInt(cursor.verseNumber),
    id: BigInt(cursor.id),
  };

  const explanations = matchedRows
    .map(({ sharedStudy, ...row }) => {
      // Older rows omitted both root timestamps. The linked study's creation
      // time is useful, but is not necessarily the explanation's original date.
      if (!row.createdOn && !row.updatedOn && sharedStudy?.createdOn) {
        row.studyCreatedOn = sharedStudy.createdOn;
      }
      const activity = latestActivityTime(row);
      return { ...row, activity: activity ? new Date(activity) : null };
    })
    .filter(row => !boundary || compareExplanationRows(row, boundary) > 0)
    .sort(compareExplanationRows)
    .slice(offset, offset + pageSizeNum);

  return [explanations, totalCount];
}

async function localizeVerseExplanationPage(serialized, { lang, includeSource, listPreview, publicList, compactList = false, allowSourceFallback }) {
  serialized.explanations = (serialized.explanations || []).map((item) =>
    withLegacyVerseExplanationFields(item),
  );
  if (publicList) {
    for (const item of serialized.explanations) {
      for (const field of ["createdBy", "updatedBy", "creatorName", "createdOn", "updatedOn", "studyCreatedOn", "promptIds", "sortOrder"]) {
        delete item[field];
      }
    }
  } else {
    await resolveVerseExplanationCreatorNames(serialized.explanations);
  }

  if (listPreview) {
    const previews = await localizeListPreviews(serialized.explanations, lang, 'explanation', { allowSourceFallback });
    if (allowSourceFallback && lang !== "en" && previews.some(({ preview }) => preview.contentLanguage === "en")) {
      serialized.previewPending = true;
    }
    serialized.explanations = previews.map(({ preview, ...row }) => {
      const listItem = toVerseExplanationListItem({
        ...row,
        explanation: preview.explanation,
        learnMore: preview.learnMore,
        preview,
        ...(includeSource ? { source: row } : {}),
      });
      if (compactList) {
        // Compact admin cards render snippets from `preview`; don't repeat the
        // same text at the top level of every response row.
        delete listItem.explanation;
        delete listItem.learnMore;
      }
      return listItem;
    });
    return { status: 200, message: 'Verse explanations fetched successfully', data: serialized };
  }

  const shouldLocalize = lang !== "en" && serialized.explanations?.length > 0;
  // Snapshot the canonical rows before translating so admin edit screens can
  // still persist English source instead of localized prose.
  const canonicalExplanations =
    shouldLocalize && includeSource
      ? structuredClone(serialized.explanations)
      : null;

  if (shouldLocalize) {
    const expls = serialized.explanations.map(
      (e) => e.exegesis?.explanationText || "",
    );
    const apps = serialized.explanations.map(
      (e) => e.exegesis?.applicationText || "",
    );
    const [tExpls, tApps] = await Promise.all([
      translateMany(expls, lang),
      translateMany(apps, lang),
    ]);
    serialized.explanations.forEach((e, i) => {
      if (e.exegesis) {
        e.exegesis.explanationText = tExpls[i] || e.exegesis.explanationText;
        e.exegesis.applicationText = tApps[i] || e.exegesis.applicationText;
      }
      // List cards render the legacy fields, so keep them aligned with the
      // translated exegesis instead of leaving them in English.
      e.explanation = e.exegesis?.explanationText || e.explanation;
      e.application = e.exegesis?.applicationText || e.application;
    });
  }

  if (canonicalExplanations) {
    serialized.explanations = serialized.explanations.map((item, index) => ({
      ...item,
      source: canonicalExplanations[index],
    }));
  }

  const result = {
    status: 200,
    message: "Verse explanations fetched successfully",
    data: {
      ...serialized,
      explanations: serialized.explanations.map(toVerseExplanationListItem),
    },
  };
  return result;
}

export async function verseExplanationSavePreview(row) {
  const [{ preview }] = await localizeListPreviews([row], "en", "explanation");
  return {
    ...toVerseExplanationListItem({ ...row, explanation: preview.explanation, learnMore: preview.learnMore, preview }),
    sharedStudyVersion: row.sharedStudyVersion,
    nkjvPreview: hasNkjv() && /^(BSB|Berean)$/i.test(row.bibleVersion),
  };
}

export const addVerseNote = async (data, userId) => {
  const { bookName, chapter, verseNumber, verseNumbers, note } = data;
  if (!bookName || !chapter || !note)
    return { status: 400, message: "bookName, chapter, and note are required" };

  const verses = verseNumbers || (verseNumber ? [verseNumber] : []);
  if (verses.length === 0)
    return { status: 400, message: "verseNumber or verseNumbers is required" };

  const added = [];
  for (const v of verses) {
    try {
      const existingNote = await prisma.note.findUnique({
        where: {
          createdBy_bookName_chapter_verseNumber: {
            createdBy: userId,
            bookName,
            chapter: BigInt(chapter),
            verseNumber: BigInt(v),
          },
        },
      });

      let verseNote;
      if (existingNote) {
        verseNote = await prisma.note.update({
          where: { id: existingNote.id },
          data: {
            note,
            createdOn: new Date(),
          },
        });
      } else {
        verseNote = await prisma.note.create({
          data: {
            bookName,
            chapter: BigInt(chapter),
            verseNumber: BigInt(v),
            note,
            createdBy: userId,
            createdOn: new Date(),
          },
        });
      }
      added.push({
        id: Number(verseNote.id),
        bookName: verseNote.bookName,
        chapter: Number(verseNote.chapter),
        verseNumber: Number(verseNote.verseNumber),
        note: verseNote.note,
        createdBy: verseNote.createdBy,
        createdOn: verseNote.createdOn
          ? verseNote.createdOn.toISOString()
          : null,
      });
    } catch (error) {
      console.error("Error adding note for verse", v, error);
    }
  }

  return { status: 200, message: "Verse note added successfully", data: added };
};

export const getVerseNote = async (data, userId) => {
  const whereClause = { createdBy: userId };
  if (data.bookName) whereClause.bookName = data.bookName;
  if (data.chapter) whereClause.chapter = BigInt(data.chapter);
  if (data.verseNumber) whereClause.verseNumber = BigInt(data.verseNumber);

  const notes = await prisma.note.findMany({
    where: whereClause,
    orderBy: { createdOn: "desc" },
  });
  const serializedNotes = notes.map((n) => ({
    id: Number(n.id),
    bookName: n.bookName,
    chapter: Number(n.chapter),
    verseNumber: Number(n.verseNumber),
    note: n.note,
    createdBy: n.createdBy,
    createdOn: n.createdOn ? n.createdOn.toISOString() : null,
  }));
  return {
    status: 200,
    message: "Verse notes fetched successfully",
    data: serializedNotes,
  };
};

export const deleteVerseNote = async (data, userId) => {
  const { noteId } = data;
  if (!noteId) return { status: 400, message: "Note ID is required" };

  await prisma.note.delete({
    where: { id: BigInt(noteId), createdBy: userId },
  });
  return { status: 200, message: "Verse note deleted successfully" };
};

export const getVerseByDate = async (data) => {
  const { date, lang = "en" } = data;
  if (!date) {
    return { status: 400, message: "Date is required" };
  }

  // Cache only the base verse data (non-language-specific)
  const base = await cache.getOrSet(
    "bible",
    `verse-by-date:v2:${date}`,
    async () => {
      const startDate = parseLocalDate(date);
      const endDate = new Date(startDate.getTime() + 24 * 60 * 60 * 1000 - 1);

      const dailyVerse = await prisma.dailyVerse.findFirst({
        where: {
          displayDate: {
            gte: startDate,
            lte: endDate,
          },
          isPublished: true,
        },
        orderBy: { displayDate: "asc" },
      });

      if (!dailyVerse) return null;

      const bibleVersion = dailyVerse.bibleVersion || "KJV";
      const { text: verseText, translation: effectiveVersion } =
        await fetchVerseTextWithFallback(
          bibleVersion,
          dailyVerse.bookName,
          Number(dailyVerse.chapter),
          Number(dailyVerse.verseNumber),
          dailyVerse.verseEnd ? Number(dailyVerse.verseEnd) : undefined,
        );

      return {
        dailyVerse: serializeBigInt(dailyVerse),
        bibleVersion: effectiveVersion,
        verseText,
      };
    },
    3600,
  );

  if (!base)
    return { status: 200, message: "No daily verse found for the given date" };

  const { dailyVerse: dv, bibleVersion, verseText } = base;

  let explanation = dv.explanation ?? null;
  let learnMore = dv.learnMore ?? null;

  // Prefer VerseExplanation table, fallback to DailyVerse embedded
  const explanationRecord = await getVerseExplanationData(
    dv.bookName,
    dv.chapter,
    dv.verseNumber,
  );
  if (explanationRecord) {
    explanation = explanationRecord.explanation ?? explanation;
    learnMore = explanationRecord.learnMore ?? learnMore;
  }

  const verseByDateResult = {
    status: 200,
    message: "Verse fetched successfully",
    data: {
      ...dv,
      reference: `${dv.bookName} ${dv.chapter}:${dv.verseNumber}${dv.verseEnd && Number(dv.verseEnd) > Number(dv.verseNumber) ? `-${dv.verseEnd}` : ''}`,
      translation: bibleVersion,
      bibleVersion,
      text: verseText,
      verseText,
      explanation,
      learnMore,
    },
  };
  verseByDateResult.data = await readerEdition(data.bibleVersion, getVerses).daily(verseByDateResult.data);
  const finalResult =
    lang !== "en"
      ? {
          ...verseByDateResult,
          data: await translateDailyVerseContent(verseByDateResult.data, lang),
        }
      : {
          ...verseByDateResult,
          data: withContentLanguage(verseByDateResult.data, SOURCE_LANGUAGE),
        };

  return finalResult;
};

/** Fetch verse explanation from DB by book/chapter/verse */
async function getVerseExplanationData(bookName, chapter, verseNumber) {
  try {
    return await sharedStudy().verseExplanation.findUnique({
      where: {
        bookName_chapter_verseNumber: {
          bookName,
          chapter: BigInt(chapter),
          verseNumber: BigInt(verseNumber),
        },
      },
    });
  } catch {
    return null;
  }
}

export const getTodaysVerse = async (data = {}) => {
  const { lang = "en" } = data;

  // Cache only the base verse data (non-language-specific)
  const base = await cache.getOrSet(
    "bible",
    "todays-verse:v2",
    async () => {
      const today = utcToday();

      let dailyVerse = await prisma.dailyVerse.findFirst({
        where: { displayDate: { gte: today }, isPublished: true },
        orderBy: { displayDate: "asc" },
      });

      if (!dailyVerse) {
        dailyVerse = await prisma.dailyVerse.findFirst({
          where: { isPublished: true },
          orderBy: { displayDate: "desc" },
        });
      }

      if (!dailyVerse) return null;

      const bibleVersion = dailyVerse.bibleVersion || "KJV";
      const { text: verseText, translation: effectiveVersion } =
        await fetchVerseTextWithFallback(
          bibleVersion,
          dailyVerse.bookName,
          Number(dailyVerse.chapter),
          Number(dailyVerse.verseNumber),
          dailyVerse.verseEnd ? Number(dailyVerse.verseEnd) : undefined,
        );

      // Fetch explanation inside cache so it's cached together
      let explanation = dailyVerse.explanation ?? null;
      let learnMore = dailyVerse.learnMore ?? null;
      if (!explanation) {
        try {
          const explanationRecord = await getVerseExplanationData(
            dailyVerse.bookName,
            dailyVerse.chapter,
            dailyVerse.verseNumber,
          );
          explanation = explanationRecord?.explanation ?? null;
          learnMore = explanationRecord?.learnMore ?? null;
        } catch (e) {
          console.warn("Could not fetch verse explanation:", e.message);
        }
      }

      return {
        dailyVerse: serializeBigInt(dailyVerse),
        bibleVersion: effectiveVersion,
        verseText,
        explanation,
        learnMore,
      };
    },
    1800,
  );

  if (!base) return { status: 200, message: "No daily verse found for today" };

  const {
    dailyVerse: dv,
    bibleVersion,
    verseText,
    explanation: dvExplanation,
    learnMore: dvLearnMore,
  } = base;

  const todaysVerseResult = {
    status: 200,
    message: "Today's verse fetched successfully",
    data: {
      ...dv,
      reference: `${dv.bookName} ${dv.chapter}:${dv.verseNumber}`,
      translation: bibleVersion,
      bibleVersion,
      text: verseText,
      verseText,
      explanation: dvExplanation,
      learnMore: dvLearnMore,
    },
  };
  const dailyReader = readerEdition(data.bibleVersion, getVerses);
  todaysVerseResult.data = await dailyReader.daily(todaysVerseResult.data);
  const normLang = String(lang || "en")
    .trim()
    .toLowerCase();
  if (normLang === "en") return todaysVerseResult;

  const translationKey = `todays-verse:v12:translated:${normLang}:${dailyReader.id}:${dailyTranslationSourceKey(dv)}`;
  return getCachedDailyTranslationOrWarm({
    cacheKey: translationKey,
    sourceResult: todaysVerseResult,
    language: normLang,
    translate: translateDailyVerseContent,
  });
};

export const getDailyVerseByRef = async (data) => {
  const { bookName, chapter, verseNumber, lang = "en" } = data || {};
  if (!bookName || !chapter || !verseNumber) {
    return {
      status: 400,
      message: "bookName, chapter, and verseNumber are required",
    };
  }

  const base = await cache.getOrSet(
    "bible",
    `daily-verse-ref:${bookName}:${chapter}:${verseNumber}`,
    async () => {
      const dailyVerse = await prisma.dailyVerse.findFirst({
        where: {
          bookName: { equals: bookName, mode: "insensitive" },
          chapter: BigInt(chapter),
          verseNumber: BigInt(verseNumber),
          isPublished: true,
        },
        orderBy: { updatedOn: "desc" },
      });

      return dailyVerse || null;
    },
    86400,
  );

  if (!base) {
    return { status: 404, message: "No daily verse found for this reference" };
  }

  const dv = await readerEdition(data.bibleVersion, getVerses).daily(serializeBigInt(base));
  const result = {
    status: 200,
    message: "Daily verse found",
    data: dv,
  };
  return lang !== "en"
    ? {
        ...result,
        data: await translateDailyVerseContent(result.data, lang),
      }
    : result;
};

export const getTodaysDevotion = async (data = {}) => {
  const { lang = "en" } = data;

  const base = await cache.getOrSet(
    "bible",
    "todays-devotion",
    async () => {
      const today = utcToday();

      let dailyDevotion = await sharedStudy().dailyDevotion.findFirst({
        where: { displayDate: { gte: today }, isPublished: true },
        orderBy: { displayDate: "asc" },
      });

      if (!dailyDevotion) {
        dailyDevotion = await sharedStudy().dailyDevotion.findFirst({
          where: { isPublished: true },
          orderBy: { displayDate: "desc" },
        });
      }

      return dailyDevotion;
    },
    1800,
  );

  if (!base)
    return { status: 404, message: "No daily devotion found for today" };

  const dailyReader = readerEdition(data.bibleVersion, getVerses);
  const dv = await dailyReader.daily(serializeBigInt(shapeDailyDevotion(base)));
  const result = {
    status: 200,
    message: "Today's devotion fetched successfully",
    data: dv,
  };
  const normLang = String(lang || "en")
    .trim()
    .toLowerCase();
  if (normLang === "en") return result;

  const translationKey = `todays-devotion:v12:translated:${normLang}:${dailyReader.id}:${dailyTranslationSourceKey(dv)}`;
  return getCachedDailyTranslationOrWarm({
    cacheKey: translationKey,
    sourceResult: result,
    language: normLang,
    translate: translateDailyDevotionContent,
  });
};

export const getDevotionByDate = async (data) => {
  const { date, lang = "en" } = data;
  if (!date) {
    return { status: 400, message: "Date is required" };
  }

  const base = await cache.getOrSet(
    "bible",
    `devotion-by-date:${date}`,
    async () => {
      const startDate = parseLocalDate(date);
      const endDate = new Date(startDate.getTime() + 24 * 60 * 60 * 1000 - 1);

      const whereClause = {
        displayDate: {
          gte: startDate,
          lte: endDate,
        },
        isPublished: true,
      };

      const devotions = await sharedStudy().dailyDevotion.findMany({
        where: whereClause,
        orderBy: { displayDate: "asc" },
        take: 1,
      });

      return devotions.length > 0 ? devotions[0] : null;
    },
    3600,
  );

  if (!base)
    return { status: 404, message: "No devotion found for the given date" };

  const dv = await readerEdition(data.bibleVersion, getVerses).daily(serializeBigInt(shapeDailyDevotion(base)));
  const result = {
    status: 200,
    message: "Devotion fetched successfully",
    data: dv,
  };
  return lang !== "en"
    ? {
        ...result,
        data: await translateDailyDevotionContent(result.data, lang),
      }
    : result;
};

export const getAllDailyDevotionsPublic = async (data) => {
  const {
    page = 0,
    size = 12,
    startDate,
    endDate,
    smartDefault,
    futureDays = 2,
    lang = "en",
  } = data || {};
  const pageNum = parseInt(page) || 0;
  const pageSize = Math.min(parseInt(size) || 12, 50);

  const whereClause = { isPublished: true };

  if (startDate || endDate) {
    whereClause.displayDate = {};
    if (startDate) whereClause.displayDate.gte = parseLocalDate(startDate);
    if (endDate) whereClause.displayDate.lte = parseLocalDate(endDate);
  }

  if (smartDefault) {
    const today = utcToday();

    const futureDate = utcToday(futureDays || 2);

    whereClause.OR = [
      { displayDate: { gte: today, lte: futureDate }, isPublished: true },
      { displayDate: { lt: today }, isPublished: true },
    ];
  }

  const [devotions, totalElements] = await Promise.all([
    sharedStudy().dailyDevotion.findMany({
      where: whereClause,
      orderBy: { displayDate: "desc" },
      skip: pageNum * pageSize,
      take: pageSize,
    }),
    prisma.dailyDevotion.count({ where: whereClause }),
  ]);

  let content = serializeBigInt(devotions.map(shapeDailyDevotion));
  const totalPages = Math.ceil(totalElements / pageSize);

  if (lang !== "en" && content.length > 0) {
    content = await Promise.all(
      content.map((item) => translateDailyDevotionContent(item, lang)),
    );
  }

  const result = {
    status: 200,
    message: "Daily devotions fetched successfully",
    data: {
      content,
      currentPage: pageNum,
      pageSize,
      totalElements,
      totalPages,
      hasNext: pageNum < totalPages - 1,
      hasPrevious: pageNum > 0,
      isFirst: pageNum === 0,
      isLast: pageNum >= totalPages - 1,
    },
  };
  return result;
};

export const getTodaysExegesis = async (data = {}) => {
  const { lang = "en" } = data;

  const exegesis = await cache.getOrSet(
    "bible",
    "todays-exegesis",
    async () => {
      const today = utcToday();

      let base = await prisma.dailyExegesis.findFirst({
        where: { displayDate: { gte: today }, isPublished: true },
        orderBy: { displayDate: "asc" },
      });

      if (!base) {
        base = await prisma.dailyExegesis.findFirst({
          where: { isPublished: true },
          orderBy: { displayDate: "desc" },
        });
      }

      if (!base) return null;

      return serializeBigInt(base);
    },
    1800,
  );

  if (!exegesis)
    return { status: 404, message: "No daily exegesis found for today" };

  if (lang !== "en") {
    return {
      status: 200,
      message: "Today's exegesis fetched successfully",
      data: await translateDailyExegesisContent(exegesis, lang),
    };
  }

  return {
    status: 200,
    message: "Today's exegesis fetched successfully",
    data: withContentLanguage(exegesis, SOURCE_LANGUAGE),
  };
};

export const getExegesisByDate = async (data) => {
  const { date, lang = "en" } = data;
  if (!date) return { status: 400, message: "Date is required" };

  const startDate = parseLocalDate(date);
  const endDate = new Date(startDate.getTime() + 24 * 60 * 60 * 1000 - 1);

  const base = await prisma.dailyExegesis.findFirst({
    where: {
      displayDate: { gte: startDate, lte: endDate },
      isPublished: true,
    },
    orderBy: { displayDate: "asc" },
  });

  if (!base)
    return { status: 404, message: "No exegesis found for the given date" };

  const exegesis = serializeBigInt(base);
  const dataOut =
    lang !== "en"
      ? await translateDailyExegesisContent(exegesis, lang)
      : exegesis;
  const result = {
    status: 200,
    message: "Daily exegesis fetched successfully",
    data: dataOut,
  };
  return result;
};

export const getAllDailyExegesisPublic = async (data) => {
  const {
    page = 0,
    size = 12,
    startDate,
    endDate,
    smartDefault,
    futureDays = 2,
    lang = "en",
  } = data || {};
  const pageNum = parseInt(page) || 0;
  const pageSize = Math.min(parseInt(size) || 12, 50);

  const whereClause = { isPublished: true };

  if (startDate || endDate) {
    whereClause.displayDate = {};
    if (startDate) whereClause.displayDate.gte = parseLocalDate(startDate);
    if (endDate) whereClause.displayDate.lte = parseLocalDate(endDate);
  }

  if (smartDefault) {
    const today = utcToday();

    const futureDate = utcToday(futureDays || 2);

    whereClause.OR = [
      { displayDate: { gte: today, lte: futureDate }, isPublished: true },
      { displayDate: { lt: today }, isPublished: true },
    ];
  }

  const [items, totalElements] = await Promise.all([
    prisma.dailyExegesis.findMany({
      where: whereClause,
      orderBy: { displayDate: "desc" },
      skip: pageNum * pageSize,
      take: pageSize,
    }),
    prisma.dailyExegesis.count({ where: whereClause }),
  ]);

  let content = serializeBigInt(items);
  if (lang !== "en" && content.length > 0) {
    content = await Promise.all(
      content.map((item) => translateDailyExegesisContent(item, lang)),
    );
  }

  const totalPages = Math.ceil(totalElements / pageSize);
  const result = {
    status: 200,
    message: "Daily exegesis fetched successfully",
    data: {
      content,
      currentPage: pageNum,
      pageSize,
      totalElements,
      totalPages,
      hasNext: pageNum < totalPages - 1,
      hasPrevious: pageNum > 0,
      isFirst: pageNum === 0,
      isLast: pageNum >= totalPages - 1,
    },
  };

  return result;
};

export const getHomeStats = async (userId) => {
  return cache.getOrSet(
    "bible",
    `home-stats:${userId}`,
    async () => {
      const [
        highlightCount,
        favoriteCount,
        noteCount,
        planProgressCount,
        recentReads,
        readBooks,
        readChapters,
      ] = await Promise.all([
        prisma.highlight.count({ where: { createdBy: userId } }),
        prisma.favorite.count({ where: { createdBy: userId } }),
        prisma.note.count({ where: { createdBy: userId } }),
        prisma.userPlanProgress.count({ where: { userId } }),
        prisma.readHistory.findMany({
          where: { createdBy: userId },
          take: 5,
          orderBy: { createdOn: "desc" },
        }),
        prisma.readHistory.findMany({
          where: { createdBy: userId },
          distinct: ["bookName"],
          select: { bookName: true },
        }),
        prisma.readHistory.findMany({
          where: { createdBy: userId },
          distinct: ["bookName", "chapter"],
          select: { bookName: true, chapter: true },
        }),
      ]);

      const seenBooks = new Set();
      const recentActivity = [];
      for (const r of recentReads) {
        const key = r.bookName.toLowerCase();
        if (seenBooks.has(key)) continue;
        seenBooks.add(key);
        recentActivity.push({
          bookName: r.bookName,
          chapter: Number(r.chapter),
          verseNumber: Number(r.verseNumber),
          updatedOn: r.createdOn ? r.createdOn.toISOString() : null,
        });
        if (recentActivity.length >= 3) break;
      }

      // Last chapter the user read + how many distinct verses within it they
      // have recorded. This drives the "Continue Reading" chapter % so it
      // accumulates across sessions instead of resetting on re-entry.
      const lastRead = recentReads.length ? recentReads[0] : null;
      let lastReadChapterVersesRead = 0;
      if (lastRead) {
        const lastReadVerses = await prisma.readHistory.findMany({
          where: {
            createdBy: userId,
            bookName: lastRead.bookName,
            chapter: lastRead.chapter,
          },
          distinct: ["verseNumber"],
          select: { verseNumber: true },
        });
        lastReadChapterVersesRead = lastReadVerses.length;
      }

      return {
        status: 200,
        message: "Home stats fetched successfully",
        data: {
          booksRead: readBooks.length,
          chaptersRead: readChapters.length,
          highlights: highlightCount,
          notes: noteCount,
          favorites: favoriteCount,
          planProgressCount,
          recentActivity,
          lastRead: lastRead
            ? {
                bookName: lastRead.bookName,
                chapter: Number(lastRead.chapter),
                verseNumber: Number(lastRead.verseNumber),
                versesRead: lastReadChapterVersesRead,
                updatedAt: lastRead.createdOn
                  ? lastRead.createdOn.toISOString()
                  : null,
              }
            : null,
        },
      };
    },
    30,
  );
};

/** Format a date as a locale-aware relative time string (Node Intl is guaranteed) */
function formatActivityTime(time, lang = "en") {
  if (!time) return "";
  const date = new Date(time);
  const now = new Date();

  const isToday =
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear();

  const yesterday = new Date();
  yesterday.setDate(now.getDate() - 1);

  const isYesterday =
    date.getDate() === yesterday.getDate() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getFullYear() === yesterday.getFullYear();

  if (isToday)
    return date.toLocaleTimeString(lang, {
      hour: "2-digit",
      minute: "2-digit",
    });

  if (isYesterday) {
    try {
      return new Intl.RelativeTimeFormat(lang, { numeric: "auto" }).format(
        -1,
        "day",
      );
    } catch {
      return date.toLocaleDateString(lang, { weekday: "long" });
    }
  }

  const diffDays = (now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24);
  if (diffDays < 7) return date.toLocaleDateString(lang, { weekday: "short" });

  return date.toLocaleDateString(lang, {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
}

export const getRecentActivity = async (userId, limit = 10, lang = "en") => {
  lang = normalizeLanguage(lang);
  const limitNum = Math.max(1, Math.min(parseInt(limit, 10) || 10, 20));

  const [
    recentReads,
    recentHighlights,
    recentNotes,
    recentFavorites,
    planProgress,
  ] = await Promise.all([
    prisma.readHistory.findMany({
      where: { createdBy: userId },
      take: limitNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.highlight.findMany({
      where: { createdBy: userId },
      take: limitNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.note.findMany({
      where: { createdBy: userId },
      take: limitNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.favorite.findMany({
      where: { createdBy: userId },
      take: limitNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.userPlanProgress.findMany({
      where: { userId },
      include: { readingPlan: true },
      orderBy: { lastCompletedDate: "desc" },
      take: limitNum,
    }),
  ]);

  // Translate plan titles upfront
  const planTitles = planProgress.map(
    (p) => p.readingPlan?.title || "Reading Plan",
  );
  const translatedPlanTitles =
    lang !== "en" ? await translateMany(planTitles, lang) : planTitles;

  const allActivities = [
    ...recentReads.map((r) => ({
      type: "read",
      id: r.id,
      book: r.bookName,
      chapter: Number(r.chapter),
      verse: Number(r.verseNumber),
      time: r.createdOn,
      formattedTime: formatActivityTime(r.createdOn, lang),
    })),
    ...recentHighlights.map((h) => ({
      type: "highlight",
      id: h.id,
      book: h.bookName,
      chapter: Number(h.chapter),
      verse: Number(h.verseNumber),
      colorId: Number(h.colorId),
      time: h.createdOn,
      formattedTime: formatActivityTime(h.createdOn, lang),
    })),
    ...recentNotes.map((n) => ({
      type: "note",
      id: n.id,
      book: n.bookName,
      chapter: Number(n.chapter),
      verse: Number(n.verseNumber),
      time: n.createdOn,
      formattedTime: formatActivityTime(n.createdOn, lang),
    })),
    ...recentFavorites.map((f) => ({
      type: "favorite",
      id: f.id,
      book: f.bookName,
      chapter: Number(f.chapter),
      verse: Number(f.verseNumber),
      time: f.createdOn,
      formattedTime: formatActivityTime(f.createdOn, lang),
    })),
    ...planProgress.map((p, i) => {
      const completedDays = p.completedDaysJson
        ? JSON.parse(p.completedDaysJson)
        : [];
      const lastCompleted = completedDays[completedDays.length - 1];
      const planTime = p.lastCompletedDate || p.startDate;
      return {
        type: "plan",
        id: p.id,
        book: translatedPlanTitles[i] || planTitles[i],
        chapter: lastCompleted || 0,
        verse: completedDays.length,
        time: planTime,
        formattedTime: formatActivityTime(planTime, lang),
        planId: p.planId,
        isPlanCompleted: p.isCompleted,
      };
    }),
  ].sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());

  const seenBooks = new Set();
  const activities = [];

  for (const act of allActivities) {
    if (activities.length >= limitNum) break;

    if (act.type === "plan") {
      activities.push(act);
    } else {
      const bookKey = act.book.toLowerCase();
      if (!seenBooks.has(bookKey)) {
        seenBooks.add(bookKey);
        activities.push(act);
      }
    }
  }

  const recentActivityResult = {
    status: 200,
    message: "Recent activity fetched successfully",
    data: serializeBigInt(activities),
  };
  return recentActivityResult;
};

export const deleteVerseExplanation = async (data, userId) => {
  const { id } = data;
  if (!id) return { status: 400, message: "Explanation ID is required" };

  const existing = await prisma.$transaction(async tx => {
    const deleted = await tx.verseExplanation.delete({ where: { id: BigInt(id) } });
    if (deleted.sharedStudyId != null) await deleteUnusedStudies(tx, { id: deleted.sharedStudyId });
    return deleted;
  });
  await invalidateVerseExplanationLists();
  if (existing) {
    await Promise.all([
      cache.del(
        "bible",
        verseExplanationCacheKey(
          existing.bookName,
          existing.chapter,
          existing.verseNumber,
        ),
      ),
      cache.del(
        "verse-resources",
        `${existing.bookName}:${existing.chapter}:${existing.verseNumber}`,
      ),
      cache.del(
        "verse-resources-counts",
        `${existing.bookName}:${existing.chapter}:${existing.verseNumber}`,
      ),
    ]);
  }
  return { status: 200, message: "Verse explanation deleted successfully" };
};

export const getChapterJournalPrompts = async (data) => {
  const { bookName, chapter, lang } = data || {};
  const target = normalizeLanguage(lang);

  if (!bookName || !chapter) {
    return {
      status: 400,
      message: "Book and chapter are required",
      data: null,
    };
  }

  const ch = BigInt(chapter);

  // 1) Chapter-specific prompts first (admin-curated for this exact passage)
  let specific = [];
  try {
    specific = await prisma.journalPrompt.findMany({
      where: { isActive: true, bookName, chapter: ch },
      orderBy: [{ order: "asc" }, { id: "asc" }],
      take: 3,
    });
  } catch (error) {
    // A temporary Railway/Postgres outage should not prevent the reader from
    // showing reflection prompts. Keep unexpected Prisma errors actionable.
    const isDatabaseUnavailable =
      error?.code === "P1001" || error?.meta?.code === "P1001";
    if (!isDatabaseUnavailable) throw error;

    const warningKey = `${bookName}:${chapter}`;
    if (!journalPromptDatabaseWarnings.has(warningKey)) {
      journalPromptDatabaseWarnings.add(warningKey);
      console.warn(
        `[bible] Journal prompts database unavailable for ${warningKey}; using defaults`,
      );
    }
  }

  // 2) Chapter-aware defaults keep reflection relevant when an admin has not
  //    curated all three prompts for this exact passage.
  let prompts = specific;
  if (prompts.length < 3) {
    const reference = `${bookName} ${chapter}`;
    const defaults = [
      {
        id: -1,
        prompt: `What does ${reference} reveal about God, people, or faith?`,
        category: "study",
      },
      {
        id: -2,
        prompt: `Which verse or event in ${reference} stands out to you, and why?`,
        category: "reflection",
      },
      {
        id: -3,
        prompt: `What truth from ${reference} can you apply to your life this week?`,
        category: "application",
      },
    ];
    const usedIds = new Set(prompts.map((prompt) => Number(prompt.id)));
    prompts = [
      ...prompts,
      ...defaults
        .filter((prompt) => !usedIds.has(prompt.id))
        .slice(0, 3 - prompts.length),
    ];
  }

  const serializedPrompts = serializeBigInt(prompts);
  if (target.toLowerCase() !== "en") {
    const values = serializedPrompts.flatMap((prompt) => [
      prompt.prompt || "",
      prompt.description || "",
    ]);
    const translated = await translateMany(values, target);
    serializedPrompts.forEach((prompt, index) => {
      prompt.prompt = translated[index * 2] || prompt.prompt;
      prompt.description = translated[index * 2 + 1] || prompt.description;
    });
  }

  const result = {
    status: 200,
    message: "Chapter journal prompts fetched successfully",
    data: serializedPrompts,
  };
  return result;
};

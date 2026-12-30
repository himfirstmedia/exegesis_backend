import fs from 'fs';
import { apiBibleCatalog, isApiBible, readApiBibleChapter } from './apiBible.js';
import path from 'path';
import { translateText } from "../../utils/translator.js";
import { formatApiResponse } from "../../utils/helpers.js";
import {
  getAllTranslations,
  getTranslationInfo,
  getBooks,
  getBooksWithMaxChapters,
  getChapters,
  getVerses,
  getVersesBatch,
  getVerse,
  selectChapterVerse,
  searchVerses,
  searchXmlVerses,
  getChapterRange,
  getReadingProgress,
  getChapterHeadings,
  getBookHeadings,
  BOOK_NAMES,
  getCatalog,
  getBibleMetadata,
  getXmlFilePath,
} from "./service.js";
import { prisma } from "../../config/db.js";
import { readBibleDownloadSettings } from './download-settings.js';
import {
  translateBookHeadings,
  translateChapterHeadings,
} from "./translation.js";

// Keep provider text out of XML discovery, downloads, study jobs and bulk reading.
export const onlineEdition = async (req, res, next) => {
  const { translationId, operation } = req.params;
  if (!isApiBible(translationId)) return next();
  res.setHeader('Cache-Control', 'private, no-store');
  const fail = (status, message) => res.status(status).json({ success: false, message });
  const ok = data => res.json({ success: true, data });
  const edition = apiBibleCatalog(req).find(row => row.id === translationId);
  if (!edition) return fail(403, 'Edition unavailable');
  if (!operation || operation === 'metadata') return ok(edition);
  if (req.method !== 'POST' || !['books', 'books-with-max', 'chapters', 'verse', 'verses', 'verses-batch'].includes(operation)) {
    return fail(403, 'Operation unavailable for online editions');
  }
  try {
    // These three English editions use the same 66-book chapter navigation.
    const books = await getBooksWithMaxChapters('Berean');
    if (operation === 'books' || operation === 'books-with-max') return ok(books);
    const { bookName, chapter, chapters, verseNumber } = req.body || {};
    const book = books.find(row => row.bookName.toLowerCase() === String(bookName).trim().toLowerCase());
    if (!book) return fail(400, 'Invalid book');
    if (operation === 'chapters') {
      return ok({ bookName: book.bookName, bookNumber: book.bookNumber,
        chapters: Array.from({ length: book.chaptersCount }, (_, i) => ({ chapterNumber: i + 1 })) });
    }
    const batch = operation === 'verses-batch';
    if (batch && (!Array.isArray(chapters) || chapters.length !== 1)) return fail(400, 'Request one chapter');
    const number = Number(batch ? chapters[0] : chapter);
    if (!Number.isInteger(number) || number < 1 || number > book.chaptersCount) return fail(400, 'Invalid chapter');
    if (operation === 'verse' && (!Number.isInteger(Number(verseNumber)) || Number(verseNumber) < 1)) {
      return fail(400, 'Invalid verse');
    }
    const result = await readApiBibleChapter(req, translationId, book, number);
    if (operation === 'verse') return ok(selectChapterVerse(result, Number(verseNumber)));
    return ok(batch ? [result] : result);
  } catch (error) {
    if (error.message === 'Verse not found') return fail(404, error.message);
    return fail(503, 'Online edition temporarily unavailable');
  }
};

export const listTranslations = async (req, res) => {
  try {
    const translations = (await getAllTranslations(await readBibleDownloadSettings())).concat(apiBibleCatalog(req));
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      success: true,
      count: translations.length,
      data: translations,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const getTranslation = async (req, res) => {
  try {
    const { translationId } = req.params;
    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }
    const translation = await getTranslationInfo(translationId);
    return res.status(200).json({
      success: true,
      data: translation,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const listBooks = async (req, res) => {
  try {
    const { translationId } = req.params;
    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }
    const books = await getBooks(translationId);
    return res.status(200).json({
      success: true,
      count: books.length,
      data: books,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const listBooksWithMaxChapters = async (req, res) => {
  try {
    const { translationId } = req.params;
    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }
    const books = await getBooksWithMaxChapters(translationId);
    return res.status(200).json({
      success: true,
      count: books.length,
      data: books,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const listChapters = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { bookName } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!bookName) {
      return res.status(400).json({
        success: false,
        message: "Book name is required (e.g., 'Genesis')",
      });
    }

    const chapters = await getChapters(translationId, bookName);
    return res.status(200).json({
      success: true,
      data: chapters,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const listVersesBatch = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { bookName, chapters } = req.body;

    if (!translationId) {
      return res.status(400).json({ success: false, message: "Translation ID is required" });
    }
    if (!bookName || !chapters || !Array.isArray(chapters) || chapters.length === 0) {
      return res.status(400).json({ success: false, message: "Book name and chapters array are required" });
    }

    const numericChapters = chapters.map((c) => parseInt(c));
    const data = await getVersesBatch(translationId, bookName, numericChapters);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    const msg = error?.message || String(error);
    if (msg.includes("Translation not found")) {
      return res.status(404).json({ success: false, message: msg });
    }
    console.error(`[verses-batch] Error for ${req.params.translationId}:`, msg);
    return res.status(500).json({ success: false, message: msg });
  }
};

export const listVerses = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { bookName, chapter } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!bookName || chapter === undefined) {
      return res.status(400).json({
        success: false,
        message: "Book name and chapter number are required",
      });
    }

    const verses = await getVerses(translationId, bookName, parseInt(chapter));
    return res.status(200).json({
      success: true,
      data: verses,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const getVerseByRef = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { bookName, chapter, verseNumber } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!bookName || chapter === undefined || verseNumber === undefined) {
      return res.status(400).json({
        success: false,
        message: "Book name, chapter, and verse number are required",
      });
    }
    const verseData = await getVerse(translationId, bookName, parseInt(chapter), parseInt(verseNumber));
    return res.status(200).json({
      success: true,
      data: verseData,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

// Literal, single-edition Bible text search is a free reading capability.
// Advanced FTS/cross-edition tools retain their existing subscription guards.
export const basicSearch = async (req, res) => {
  const { translationId, query, bookName, covenant, limit = 5, offset = 0 } = req.body || {};
  if (typeof translationId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(translationId) ||
      typeof query !== 'string' || query.trim().length < 3 || query.length > 200 ||
      (bookName !== undefined && !Object.values(BOOK_NAMES).includes(bookName)) ||
      (covenant !== undefined && !['all', 'ot', 'nt'].includes(covenant)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 50 || !Number.isInteger(offset) || offset < 0 || offset > 100000) {
    return res.status(400).json(formatApiResponse({ status: 400, message: 'Invalid Bible search request' }));
  }
  try {
    const result = await searchXmlVerses(translationId, query.trim(), { bookName, covenant, limit, offset });
    if (!result) return res.status(404).json(formatApiResponse({ status: 404, message: 'Bible edition unavailable' }));
    return res.json(formatApiResponse({ status: 200, message: 'OK', data: { query: query.trim(), total: result.total, page: Math.floor(offset / limit) + 1, limit, data: result.data } }));
  } catch {
    return res.status(503).json(formatApiResponse({ status: 503, message: 'Bible search temporarily unavailable' }));
  }
};

export const search = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { query, limit } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!query) {
      return res.status(400).json({
        success: false,
        message: "Search query is required",
      });
    }

    const results = await searchVerses(translationId, query, parseInt(limit) || 50);
    return res.status(200).json({
      success: true,
      count: results.length,
      query,
      data: results,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const getChapterRangeVerses = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { bookName, startChapter, endChapter } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!bookName || startChapter === undefined || endChapter === undefined) {
      return res.status(400).json({
        success: false,
        message: "Book name, start chapter, and end chapter are required",
      });
    }
    const verses = await getChapterRange(translationId, bookName, parseInt(startChapter), parseInt(endChapter));
    return res.status(200).json({
      success: true,
      data: verses,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const listChapterHeadings = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { bookName, chapter, lang = req.query?.lang || "en" } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!bookName || chapter === undefined) {
      return res.status(400).json({
        success: false,
        message: "Book name and chapter number are required",
      });
    }

    const result = await getChapterHeadings({
      bookName,
      chapter: parseInt(chapter),
    });
    const data = await translateChapterHeadings(result.data, lang);
    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const listBookHeadings = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { bookName, lang = req.query?.lang || "en" } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!bookName) {
      return res.status(400).json({
        success: false,
        message: "Book name is required (e.g., 'Genesis')",
      });
    }

    const result = await getBookHeadings({ bookName });
    const data = await translateBookHeadings(result.data, lang);
    return res.status(200).json({
      success: true,
      data,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const getReading = async (req, res) => {
  try {
    const { translationId } = req.params;
    const { startBook, startChapter, endBook, endChapter } = req.body;

    if (!translationId) {
      return res.status(400).json({
        success: false,
        message: "Translation ID is required",
      });
    }

    if (!startBook || !endBook) {
      return res.status(400).json({
        success: false,
        message: "Start book and end book names are required",
      });
    }

    const reading = await getReadingProgress(
      translationId,
      startBook,
      parseInt(startChapter) || 1,
      endBook,
      parseInt(endChapter) || 1
    );

    return res.status(200).json({
      success: true,
      data: reading,
    });
  } catch (error) {
    return res.status(404).json({
      success: false,
      message: error.message,
    });
  }
};

export const getTranslationSettings = async (req, res) => {
  try {
    const [freeSetting, defaultSetting] = await Promise.all([
      prisma.siteSetting.findUnique({ where: { key: "freeTranslationsOnly" } }),
      prisma.siteSetting.findUnique({ where: { key: "defaultTranslationId" } }),
    ]);
    return res.status(200).json({
      success: true,
      data: {
        freeTranslationsOnly: freeSetting ? freeSetting.value === "true" : false,
        defaultTranslationId: defaultSetting?.value || "Berean",
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

export const getBookNames = (req, res) => {
  return res.status(200).json({
    success: true,
    count: BOOK_NAMES.length,
    data: BOOK_NAMES,
  });


};

export const getTranslationText = async (req, res) => {

  try {
    const { text,lang } = await req.body;


    if (!text) {
      return res.status(200).json({
        success: false,
        message: "Text to translate is required",
        returnCode:400
      });
    }
    const translation = await translateText(text, lang);
    return res.status(200).json({
      success: true,
      data: translation,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

// ── Translation ID mapping from search_index values to abbreviation badges ──
const TRANSLATION_ABBR = {
  Berean: 'BSB', KJV: 'KJV', WEB: 'WEB', ASV: 'ASV',
  YLT: 'YLT', Darby: 'DBY', Webster: 'WBS', BBE: 'BBE',
};

const buildPrefixTsQuery = (input = '') => {
  const terms = input
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map(term => term.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean);

  return terms.map(term => `${term}:*`).join(' & ');
};

export const searchCross = async (req, res) => {
  try {
    const { query, translations, bookName, limit, offset } = req.body;

    if (!query || query.trim().length < 2) {
      return res.status(400).json(formatApiResponse({
        status: 400,
        message: 'Search query must be at least 2 characters',
      }));
    }

    const maxLimit = Math.min(parseInt(limit) || 50, 200);
    const skip = parseInt(offset) || 0;
    const searchTerm = query.trim();

    const conditions = [];
    const params = [];
    let paramCount = 0;

    const addParam = (val) => {
      paramCount++;
      params.push(val);
      return `$${paramCount}`;
    };

    if (Array.isArray(translations) && translations.length > 0) {
      conditions.push(`translation = ANY(${addParam(translations)})`);
    }

    if (bookName) {
      conditions.push(`LOWER(book_name) = LOWER(${addParam(bookName)})`);
    }

    let results;

    // Try prefix tsvector search first, fall back to ILIKE if verse_tsv column doesn't exist.
    // Prefix search makes queries like "begin" match "begin", "beginning", etc.
    try {
      const prefixTsQuery = buildPrefixTsQuery(searchTerm);
      const likeParam = addParam(`%${searchTerm}%`);
      const tsParam = prefixTsQuery ? addParam(prefixTsQuery) : null;

      conditions.push(tsParam
        ? `(verse_tsv @@ to_tsquery('english', ${tsParam}) OR verse_text ILIKE ${likeParam})`
        : `verse_text ILIKE ${likeParam}`);

      const rankExpr = tsParam
        ? `ts_rank(verse_tsv, to_tsquery('english', ${tsParam}))`
        : '0';

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const totalSql = `SELECT COUNT(*)::int AS total FROM search_index ${whereClause}`;
      const totalResult = await prisma.$queryRawUnsafe(totalSql, ...params);
      const total = totalResult[0]?.total || 0;

      const dataSql = `
        SELECT
          translation,
          book_number,
          book_name,
          chapter,
          verse,
          verse_text,
          ${rankExpr} AS rank
        FROM search_index
        ${whereClause}
        ORDER BY rank DESC, book_number ASC, chapter ASC, verse ASC
        OFFSET ${skip}
        LIMIT ${maxLimit}
      `;

      const data = await prisma.$queryRawUnsafe(dataSql, ...params);

      results = (data).map(row => ({
        translation: row.translation,
        translationAbbr: TRANSLATION_ABBR[row.translation] || row.translation,
        book_number: Number(row.book_number),
        book_name: row.book_name,
        chapter: Number(row.chapter),
        verse: Number(row.verse),
        verse_text: row.verse_text,
        rank: row.rank ? Number(row.rank) : 0,
      }));

      return res.json(formatApiResponse({
        status: 200,
        message: "OK",
        data: { query: searchTerm, total, page: Math.floor(skip / maxLimit) + 1, limit: maxLimit, data: results },
      }));
    } catch (tsErr) {
      // verse_tsv column doesn't exist yet — fall back to ILIKE across translations
      console.warn('[searchCross] verse_tsv not available, falling back to ILIKE');

      // Rebuild params cleanly for the ILIKE path (discard tsquery params)
      const ilikeParams = [];
      let ilikeIdx = 0;
      const addILikeParam = (val) => {
        ilikeIdx++;
        ilikeParams.push(val);
        return `$${ilikeIdx}`;
      };

      const ilikeConditions = [];
      if (Array.isArray(translations) && translations.length > 0) {
        ilikeConditions.push(`translation = ANY(${addILikeParam(translations)})`);
      }
      if (bookName) {
        ilikeConditions.push(`LOWER(book_name) = LOWER(${addILikeParam(bookName)})`);
      }
      ilikeConditions.push(`verse_text ILIKE ${addILikeParam(`%${searchTerm}%`)}`);

      const ilikeWhere = ilikeConditions.length > 0 ? `WHERE ${ilikeConditions.join(' AND ')}` : '';

      const ilikeTotalSql = `SELECT COUNT(*)::int AS total FROM search_index ${ilikeWhere}`;
      const ilikeTotalResult = await prisma.$queryRawUnsafe(ilikeTotalSql, ...ilikeParams);
      const ilikeTotal = ilikeTotalResult[0]?.total || 0;

      const ilikeDataSql = `
        SELECT
          translation,
          book_number,
          book_name,
          chapter,
          verse,
          verse_text
        FROM search_index
        ${ilikeWhere}
        ORDER BY book_number ASC, chapter ASC, verse ASC
        OFFSET ${skip}
        LIMIT ${maxLimit}
      `;

      const ilikeData = await prisma.$queryRawUnsafe(ilikeDataSql, ...ilikeParams);

      results = (ilikeData).map(row => ({
        translation: row.translation,
        translationAbbr: TRANSLATION_ABBR[row.translation] || row.translation,
        book_number: Number(row.book_number),
        book_name: row.book_name,
        chapter: Number(row.chapter),
        verse: Number(row.verse),
        verse_text: row.verse_text,
        rank: 0,
      }));

      return res.json(formatApiResponse({
        status: 200,
        message: "OK",
        data: { query: searchTerm, total: ilikeTotal, page: Math.floor(skip / maxLimit) + 1, limit: maxLimit, data: results },
      }));
    }
  } catch (error) {
    console.error('[searchCross] error:', error);
    return res.status(500).json(formatApiResponse({
      status: 500,
      message: error.message,
    }));
  }
};

// `search_index` is populated only for the seeded English translations. Cache
// which translation ids exist there so requests for catalog-only translations
// can skip the empty SQL query and use their XML instead.
const SEARCH_INDEX_PRESENCE_TTL_MS = 10 * 60 * 1000;
const searchIndexPresence = new Map();

const translationHasSearchIndex = async (translationId) => {
  const cached = searchIndexPresence.get(translationId);
  if (cached && Date.now() - cached.checkedAt < SEARCH_INDEX_PRESENCE_TTL_MS) {
    return cached.present;
  }
  const rows = await prisma.$queryRawUnsafe(
    'SELECT 1 AS present FROM search_index WHERE translation = $1 LIMIT 1',
    translationId,
  );
  const present = rows.length > 0;
  if (searchIndexPresence.size > 100) searchIndexPresence.clear();
  searchIndexPresence.set(translationId, {
    present,
    checkedAt: Date.now(),
  });
  return present;
};

export const searchFTS = async (req, res) => {
  try {
    // Support both URL param (legacy) and body param (new)
    const translationId = req.params.translationId || req.body.translationId;
    const { query, limit, offset, bookName, covenant } = req.body;

    if (!query || query.trim().length < 2) {
      return res.status(400).json(formatApiResponse({
        status: 400,
        message: 'Search query must be at least 2 characters',
      }));
    }

    const maxLimit = Math.min(parseInt(limit) || 50, 200);
    const skip = parseInt(offset) || 0;
    const searchTerm = query.trim();

    const indexed = translationId
      ? await translationHasSearchIndex(translationId)
      : true;

    let resultTotal = 0;
    let resultRows = [];

    if (indexed) {
      const conditions = [];
      const params = [];
      let paramCount = 0;

      const addParam = (val) => {
        paramCount++;
        params.push(val);
        return `$${paramCount}`;
      };

      const prefixTsQuery = buildPrefixTsQuery(searchTerm);
      const likeParam = addParam(`%${searchTerm}%`);
      const tsParam = prefixTsQuery ? addParam(prefixTsQuery) : null;

      conditions.push(tsParam
        ? `(verse_tsv @@ to_tsquery('english', ${tsParam}) OR verse_text ILIKE ${likeParam})`
        : `verse_text ILIKE ${likeParam}`);

      const rankExpr = tsParam
        ? `ts_rank(verse_tsv, to_tsquery('english', ${tsParam}))`
        : '0';

      if (translationId) {
        conditions.push(`translation = ${addParam(translationId)}`);
      }
      if (bookName) {
        conditions.push(`LOWER(book_name) = LOWER(${addParam(bookName)})`);
      }
      if (covenant === 'ot') {
        conditions.push(`book_number BETWEEN ${addParam(1)} AND ${addParam(39)}`);
      } else if (covenant === 'nt') {
        conditions.push(`book_number BETWEEN ${addParam(40)} AND ${addParam(66)}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

      const totalSql = `SELECT COUNT(*)::int AS total FROM search_index ${whereClause}`;
      const totalResult = await prisma.$queryRawUnsafe(totalSql, ...params);
      resultTotal = totalResult[0]?.total || 0;

      const dataSql = `
        SELECT
          book_number,
          book_name,
          chapter,
          verse,
          verse_text,
          ${rankExpr} AS rank
        FROM search_index
        ${whereClause}
        ORDER BY rank DESC, book_number ASC, chapter ASC, verse ASC
        OFFSET ${skip}
        LIMIT ${maxLimit}
      `;

      resultRows = await prisma.$queryRawUnsafe(dataSql, ...params);
    } else {
      // Catalog translations have no rows in search_index. Search their XML
      // through a cached offset index instead of returning an empty page.
      const xmlResult = await searchXmlVerses(translationId, searchTerm, {
        bookName,
        covenant,
        limit: maxLimit,
        offset: skip,
      });
      if (xmlResult) {
        resultTotal = xmlResult.total;
        resultRows = xmlResult.data;
      }
    }

    // Generate headline with <mark> tags around matched terms
    const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedTerm = escapeRegex(searchTerm);
    const markPattern = new RegExp(`(${escapedTerm})`, 'gi');

    const data = (resultRows).map((row) => ({
      ...row,
      headline: row.verse_text.replace(markPattern, '<mark>$1</mark>'),
      rank: row.rank ? Number(row.rank) : 0,
      book_number: Number(row.book_number),
      chapter: Number(row.chapter),
      verse: Number(row.verse),
    }));

    return res.status(200).json(formatApiResponse({
      status: 200,
      message: "OK",
      data: { query, total: resultTotal, page: Math.floor(skip / maxLimit) + 1, limit: maxLimit, data },
    }));
  } catch (error) {
    console.error('FTS search error:', error);
    return res.status(500).json(formatApiResponse({
      status: 500,
      message: error.message,
    }));
  }
};

// ── Catalog, metadata & download (on-device download feature) ──

export const listCatalog = async (req, res) => {
  try {
    const { language, search } = req.query;
    let catalog = getCatalog(await readBibleDownloadSettings()).concat(apiBibleCatalog(req));
    if (language && language !== 'all') {
      catalog = catalog.filter((c) => c.language === language);
    }
    if (search && typeof search === 'string') {
      const s = search.toLowerCase();
      catalog = catalog.filter(
        (c) =>
          c.id.toLowerCase().includes(s) ||
          c.name.toLowerCase().includes(s) ||
          c.abbreviation.toLowerCase().includes(s) ||
          c.fileName.toLowerCase().includes(s) ||
          c.languageName.toLowerCase().includes(s)
      );
    }
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
      success: true,
      count: catalog.length,
      data: catalog,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getTranslationMetadata = async (req, res) => {
  try {
    const { translationId } = req.params;
    if (!translationId) {
      return res
        .status(400)
        .json({ success: false, message: 'Translation ID is required' });
    }
    const meta = await getBibleMetadata(translationId, await readBibleDownloadSettings());
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ success: true, data: meta });
  } catch (error) {
    const status = error.message === 'Translation not found' ? 404 : 500;
    return res.status(status).json({ success: false, message: error.message });
  }
};

export const downloadTranslation = async (req, res) => {
  try {
    const { translationId } = req.params;
    res.setHeader('Cache-Control', 'no-store');
    const filePath = getXmlFilePath(translationId, await readBibleDownloadSettings());
    if (!fs.existsSync(filePath)) {
      return res
        .status(404)
        .json({ success: false, message: 'Translation not found' });
    }
    const stat = fs.statSync(filePath);
    const fileName = path.basename(filePath);
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!match || (!match[1] && !match[2])) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return res.status(416).end();
      }

      let start;
      let end;
      if (!match[1]) {
        const suffixLength = parseInt(match[2], 10);
        if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
          res.setHeader('Content-Range', `bytes */${stat.size}`);
          return res.status(416).end();
        }
        start = Math.max(0, stat.size - suffixLength);
        end = stat.size - 1;
      } else {
        start = parseInt(match[1], 10);
        end = match[2]
          ? Math.min(parseInt(match[2], 10), stat.size - 1)
          : stat.size - 1;
      }

      if (
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start < 0 ||
        start >= stat.size ||
        end < start
      ) {
        res.setHeader('Content-Range', `bytes */${stat.size}`);
        return res.status(416).end();
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${stat.size}`);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Length', chunkSize);
      res.setHeader('Content-Type', 'application/xml');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
      res.setHeader('X-Bible-Id', translationId);
      res.setHeader('X-Bible-Size', String(stat.size));
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
    res.status(200);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Type', 'application/xml');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('X-Bible-Id', translationId);
    res.setHeader('X-Bible-Size', String(stat.size));
    fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    if (error.status === 403) {
      return res.status(403).json({ success: false, message: error.message });
    }
    if (error.message === 'Translation not found') {
      return res.status(404).json({ success: false, message: error.message });
    }
    return res.status(500).json({ success: false, message: error.message });
  }
};

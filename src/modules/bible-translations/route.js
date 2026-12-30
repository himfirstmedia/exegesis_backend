import express from "express";
import { isApiBible } from './apiBible.js';
import { getBookPackManifest, downloadBookPack } from './book-packs.js';
import {
  listTranslations,
  onlineEdition,
  getTranslation,
  listBooks,
  listBooksWithMaxChapters,
  listChapters,
  listVerses,
  listVersesBatch,
  getVerseByRef,
  search,
  basicSearch,
  searchFTS,
  searchCross,
  getChapterRangeVerses,
  getReading,
  listChapterHeadings,
  listBookHeadings,
  getBookNames,
  getTranslationText,
  getTranslationSettings,
  listCatalog,
  getTranslationMetadata,
  downloadTranslation,
} from "./controller.js";
import { authenticate } from "../../middlewares/auth.middleware.js";
import { requireTier } from "../../middlewares/gating.middleware.js";
import { bibleSearchLimiter } from '../../middlewares/rateLimiter.middleware.js';
import { downloadHeadingPack, getHeadingPackManifest, downloadHeadingPackFile } from './heading-packs.js';

const router = express.Router();

router.post("/translate-text", getTranslationText);
router.get("/books/names", getBookNames);
router.post("/", listTranslations);
router.post('/basic-search', bibleSearchLimiter, basicSearch);

// New public catalog endpoints (no auth — public metadata for on-device downloads)
router.get("/catalog", listCatalog);
router.get('/book-packs/manifest', getBookPackManifest);
router.get('/book-packs/file', downloadBookPack);
router.get('/heading-packs/:language', downloadHeadingPack);
router.get('/heading-packs/:language/manifest', getHeadingPackManifest);
router.get('/heading-packs/:language/file', downloadHeadingPackFile);

const authAndTier = [authenticate, requireTier('legacy_sower')];

// Single-translation FTS search — accepts translationId in body instead of URL
router.post("/search-fts", ...authAndTier, searchFTS);

// Cross-translation search — must be BEFORE the /:translationId routes
// to avoid being captured as a translationId parameter
router.post("/search-cross", ...authAndTier, searchCross);
// The catalogue stays public. Check live account/seat access before any provider
// chapter lookup, including Redis hits, even for an administrative account.
router.all('/:translationId/:operation', (req, res, next) => {
  if (!isApiBible(req.params.translationId) || req.params.operation === 'metadata') return next('route');
  res.setHeader('Cache-Control', 'private, no-store');
  return next();
}, authenticate, requireTier('individual', { allowAdmin: false }), onlineEdition);
router.all(['/:translationId', '/:translationId/metadata'], onlineEdition);
router.post("/:translationId", getTranslation);
router.post("/:translationId/books", listBooks);
router.post("/:translationId/books-with-max", listBooksWithMaxChapters);
router.post("/:translationId/chapters", listChapters);
router.post("/:translationId/verses", listVerses);
router.post("/:translationId/verses-batch", listVersesBatch);
router.post("/:translationId/verse", getVerseByRef);
router.post("/:translationId/search", search);
// Legacy route — kept for backward compatibility
router.post("/:translationId/search-fts", ...authAndTier, searchFTS);
router.post("/:translationId/chapter-range", getChapterRangeVerses);
router.post("/:translationId/chapter-headings", listChapterHeadings);
router.post("/:translationId/book-headings", listBookHeadings);
router.post("/:translationId/reading", getReading);
// Public metadata + download — public-domain texts
router.get("/:translationId/metadata", getTranslationMetadata);
router.get("/:translationId/download", downloadTranslation);
router.get("/translate-text", getTranslationText);
router.get("/settings", getTranslationSettings);

export default router;

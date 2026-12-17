import { Router } from "express";
import { z } from "zod";
import { getVerseExplanation } from "../bible/controller.js";
import { validate } from "../../middlewares/validate.middleware.js";

const router = Router();
const request = z.object({
  book: z.string().trim().min(1).max(64),
  chapter: z.number().int().min(1).max(150),
  verse: z.number().int().min(1).max(176),
  bibleVersion: z.enum(['NKJV', 'BSB', 'Berean']).default('NKJV'),
  lang: z.string().max(10).default('en'),
});

router.post("/explain", validate(request), (req, res) => {
  const { book, chapter, verse, bibleVersion, lang } = req.body;
  req.body = { bookName: book, chapter, verseNumber: verse, bibleVersion, lang };
  return getVerseExplanation(req, res);
});
export default router;

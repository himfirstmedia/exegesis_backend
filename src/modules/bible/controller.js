import * as bibleService from "./service.js";
import { formatApiResponse } from "../../utils/helpers.js";
import { completeWordStudySurface } from "../strongs/originalHeadword.js";
import { warmExplanationPreviews } from "../admin/listPreview.js";

export const addHighlight = async (req, res) => {
  try {
    const result = await bibleService.addHighlight(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Add highlight error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error adding highlight: " + error.message,
        }),
      );
  }
};

export const getHighlights = async (req, res) => {
  try {
    const result = await bibleService.getHighlights(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get highlights error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting highlights: " + error.message,
        }),
      );
  }
};

export const deleteHighlight = async (req, res) => {
  try {
    const result = await bibleService.deleteHighlight(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Delete highlight error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error deleting highlight: " + error.message,
        }),
      );
  }
};

export const addReadHistory = async (req, res) => {
  try {
    const result = await bibleService.addReadHistory(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Add read history error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error adding read history: " + error.message,
        }),
      );
  }
};

export const getReadHistory = async (req, res) => {
  try {
    const result = await bibleService.getReadHistory(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get read history error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting read history: " + error.message,
        }),
      );
  }
};

export const getLastReadPosition = async (req, res) => {
  try {
    const result = await bibleService.getLastReadPosition(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get last read position error:", error);
    return res.status(500).json(
      formatApiResponse({
        status: 500,
        message: "Error getting last read position: " + error.message,
      }),
    );
  }
};

export const deleteReadHistory = async (req, res) => {
  try {
    const result = await bibleService.deleteReadHistory(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Delete read history error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error deleting read history: " + error.message,
        }),
      );
  }
};

export const addFavorite = async (req, res) => {
  try {
    const result = await bibleService.addFavorite(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Add favorite error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error adding favorite: " + error.message,
        }),
      );
  }
};

export const getFavorites = async (req, res) => {
  try {
    const result = await bibleService.getFavorites(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get favorites error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting favorites: " + error.message,
        }),
      );
  }
};

export const deleteFavorite = async (req, res) => {
  try {
    const result = await bibleService.deleteFavorite(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Delete favorite error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error deleting favorite: " + error.message,
        }),
      );
  }
};

export const getVerseExplanation = async (req, res) => {
  try {
    const result = await bibleService.getVerseExplanation(req.body);
    if (result.status === 200) {
      const { createdBy, updatedBy, createdOn, updatedOn, sortOrder, sharedStudyId, sharedStudyVersion, ...publicData } = result.data;
      return res.status(200).json(formatApiResponse({ ...result, data: publicData }));
    }
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get verse explanation error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting verse explanation",
        }),
      );
  }
};

export const getVerseExplanationForEdit = async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.locals.skipSuccessMessageTranslation = true;
  try {
    const result = await bibleService.getVerseExplanationForEdit(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get verse explanation for edit error:", error);
    return res.status(500).json(formatApiResponse({ status: 500, message: "Error loading verse explanation for editing" }));
  }
};

export const previewWordStudyHeadword = (req, res) => {
  const { surfaceText, strongsId } = req.body ?? {};
  if (typeof surfaceText !== 'string' || typeof strongsId !== 'string' ||
      surfaceText.length > 1000 || strongsId.length > 100) {
    return res.status(400).json(formatApiResponse({ status: 400, message: "Invalid word study heading" }));
  }
  const row = { surfaceText, strongsId };
  const completed = completeWordStudySurface(row);
  return res.status(200).json(formatApiResponse({
    status: 200, data: { surfaceText: completed === row ? null : completed.surfaceText },
  }));
};

export const addVerseExplanation = async (req, res) => {
  try {
    const body = req.body;
    const editorData = !body?.referenceOnly && Array.isArray(body?.wordStudies)
      ? { ...body, wordStudies: body.wordStudies.map(completeWordStudySurface) }
      : body;
    const result = await bibleService.addVerseExplanation(
      editorData,
      req.user.id,
    );
    if (result.status === 200 && result.data) {
      res.once("finish", () => warmExplanationPreviews(result.data, body.lang));
      if (body.compactResponse === true) {
        res.locals.skipSuccessMessageTranslation = true;
        return res.status(200).json(formatApiResponse({
          ...result, data: await bibleService.verseExplanationSavePreview(result.data),
        }));
      }
    }
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Add verse explanation error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error adding verse explanation: " + error.message,
        }),
      );
  }
};

const listVerseExplanations = async (req, res, publicList, compactList = false) => {
  try {
    if (compactList && req.body?.allowSourceFallback === true) {
      res.locals.skipSuccessMessageTranslation = true;
    }
    const result = await bibleService.getAllVersesExplanation(req.body, { publicList, compactList });
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get all verse explanations error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting verse explanations",
        }),
      );
  }
};

export const getAllVersesExplanation = (req, res) => listVerseExplanations(req, res, true);
export const getAdminVersesExplanations = (req, res) => {
  res.set("Cache-Control", "no-store");
  return listVerseExplanations(req, res, false, true);
};

export const addVerseNote = async (req, res) => {
  try {
    const result = await bibleService.addVerseNote(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Add verse note error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error adding verse note: " + error.message,
        }),
      );
  }
};

export const getVerseNote = async (req, res) => {
  try {
    const result = await bibleService.getVerseNote(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get verse note error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting verse note: " + error.message,
        }),
      );
  }
};

export const deleteVerseNote = async (req, res) => {
  try {
    const result = await bibleService.deleteVerseNote(req.body, req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Delete verse note error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error deleting verse note: " + error.message,
        }),
      );
  }
};

export const getVerseByDate = async (req, res) => {
  try {
    const result = await bibleService.getVerseByDate(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get verse by date error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting verse by date: " + error.message,
        }),
      );
  }
};

export const getTodaysVerse = async (req, res) => {
  try {
    const result = await bibleService.getTodaysVerse(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get today's verse error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting today's verse: " + error.message,
        }),
      );
  }
};

export const getTodaysDevotion = async (req, res) => {
  try {
    const result = await bibleService.getTodaysDevotion(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get today's devotion error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting today's devotion: " + error.message,
        }),
      );
  }
};

export const getTodaysExegesis = async (req, res) => {
  try {
    const result = await bibleService.getTodaysExegesis(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get today's exegesis error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting today's exegesis: " + error.message,
        }),
      );
  }
};

export const getExegesisByDate = async (req, res) => {
  try {
    const result = await bibleService.getExegesisByDate(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get exegesis by date error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting exegesis by date: " + error.message,
        }),
      );
  }
};

export const getAllDailyExegesis = async (req, res) => {
  try {
    const result = await bibleService.getAllDailyExegesisPublic(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get all daily exegesis error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting daily exegesis: " + error.message,
        }),
      );
  }
};

export const getAllDailyDevotions = async (req, res) => {
  try {
    const result = await bibleService.getAllDailyDevotionsPublic(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get all daily devotions error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting daily devotions: " + error.message,
        }),
      );
  }
};

export const getDevotionByDate = async (req, res) => {
  try {
    const result = await bibleService.getDevotionByDate(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get devotion by date error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting devotion by date: " + error.message,
        }),
      );
  }
};

export const getHomeStats = async (req, res) => {
  try {
    const result = await bibleService.getHomeStats(req.user.id);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get home stats error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting home stats: " + error.message,
        }),
      );
  }
};

export const getRecentActivity = async (req, res) => {
  try {
    const limit = req.body.limit || 10;
    const lang = req.body.lang || "en";
    const result = await bibleService.getRecentActivity(
      req.user.id,
      limit,
      lang,
    );
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get recent activity error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error getting recent activity: " + error.message,
        }),
      );
  }
};

export const getDailyVerseByRef = async (req, res) => {
  try {
    const result = await bibleService.getDailyVerseByRef(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get daily verse by ref error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error fetching daily verse: " + error.message,
        }),
      );
  }
};

export const deleteVerseExplanation = async (req, res) => {
  try {
    const result = await bibleService.deleteVerseExplanation(
      req.body,
      req.user.id,
    );
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Delete verse explanation error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error deleting verse explanation: " + error.message,
        }),
      );
  }
};

export const getChapterJournalPrompts = async (req, res) => {
  try {
    const result = await bibleService.getChapterJournalPrompts(req.body);
    return res.status(result.status).json(formatApiResponse(result));
  } catch (error) {
    console.error("Get chapter journal prompts error:", error);
    return res
      .status(500)
      .json(
        formatApiResponse({
          status: 500,
          message: "Error fetching chapter journal prompts: " + error.message,
        }),
      );
  }
};

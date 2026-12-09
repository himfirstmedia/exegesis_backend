import * as journalService from "./service.js";
import * as ledgerService from "../ledger/service.js";

export const createJournalEntry = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.createJournalEntry(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Create journal entry error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const updateJournalEntry = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.updateJournalEntry(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Update journal entry error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const deleteJournalEntry = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.deleteJournalEntry(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Delete journal entry error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getJournalEntry = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.getJournalEntry(req.body, userId);
    if (result.returnCode === 200 && !result.returnData?.isPublished && !req.hasSubscriptionAccess) {
      return res.status(403).json({ returnCode: 403, returnMessage: "Subscription required" });
    }
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get journal entry error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getAllJournalEntries = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await ledgerService.listEntries(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get all journal entries error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getJournalEntriesByVerse = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.getJournalEntriesByVerse(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get journal entries by verse error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const toggleFavorite = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.toggleFavorite(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Toggle favorite error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getJournalStats = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await ledgerService.getStats(userId, req.body?.lang);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get journal stats error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const createJournalPrompt = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.createJournalPrompt(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Create journal prompt error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getJournalPrompts = async (req, res) => {
  try {
    const result = await journalService.getJournalPrompts(req.body);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get journal prompts error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const updateJournalPrompt = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.updateJournalPrompt(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Update journal prompt error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const deleteJournalPrompt = async (req, res) => {
  try {
    const result = await journalService.deleteJournalPrompt(req.body);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Delete journal prompt error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const createJournalTemplate = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.createJournalTemplate(req.body, userId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Create journal template error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getJournalTemplates = async (req, res) => {
  try {
    const result = await journalService.getJournalTemplates(req.body);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get journal templates error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const deleteJournalTemplate = async (req, res) => {
  try {
    const result = await journalService.deleteJournalTemplate(req.body);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Delete journal template error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const exportAllEntries = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const format = req.body?.format || 'txt';
    const ids = req.body?.ids;
    const lang = req.body?.lang;
    const result = await ledgerService.exportAll(userId, format, ids, lang);
    return res.status(result.returnCode || 200).json(result);
  } catch (error) {
    console.error("Export all entries error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const exportOneEntry = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const { id, format, lang } = req.body;
    const result = await ledgerService.exportOne(id, userId, format || 'txt', lang);
    return res.status(result.returnCode || 200).json(result);
  } catch (error) {
    console.error("Export one entry error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getPublicEntries = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await ledgerService.discoverEntries(req.body, userId);
    return res.status(result.returnCode || 200).json(result);
  } catch (error) {
    console.error("Get public entries error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const toggleJournalLike = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.toggleJournalLike(req.body, userId);
    return res.status(result.returnCode || 200).json(result);
  } catch (error) {
    console.error("Toggle journal like error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const searchEntriesByStrongs = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await ledgerService.searchByStrongs(req.body, userId);
    return res.status(result.returnCode || 200).json(result);
  } catch (error) {
    console.error("Search entries by Strong's error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getUserJournalEntriesForAdmin = async (req, res) => {
  try {
    const adminId = req.user?.id;
    if (!adminId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.getUserJournalEntriesForAdmin(req.body, adminId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get user journal entries for admin error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const getJournalEntryForAdmin = async (req, res) => {
  try {
    const adminId = req.user?.id;
    if (!adminId) return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    const result = await journalService.getJournalEntryForAdmin(req.body, adminId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Get journal entry for admin error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const setJournalEntryPublicationForAdmin = async (req, res) => {
  try {
    const adminId = req.user?.id;
    if (!adminId) {
      return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    }
    const result = await journalService.setJournalEntryPublicationForAdmin(req.body, adminId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Set journal entry publication for admin error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

export const deleteJournalEntryForAdmin = async (req, res) => {
  try {
    const adminId = req.user?.id;
    if (!adminId) return res.status(401).json({ returnCode: 401, returnMessage: "Unauthorized" });
    const result = await journalService.deleteJournalEntryForAdmin(req.body, adminId);
    return res.status(result.returnCode || 500).json(result);
  } catch (error) {
    console.error("Delete journal entry for admin error:", error);
    return res.status(500).json({ returnCode: 500, returnMessage: "Internal server error" });
  }
};

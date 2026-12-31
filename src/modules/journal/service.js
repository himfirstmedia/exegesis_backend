import { localizeListPreviews } from '../admin/listPreview.js';
import { serializeBigInt } from "../../utils/helpers.js";
import { changedFields } from "../../utils/rowPatch.js";
import { prisma } from "../../config/db.js";
import { cache } from "../../services/cacheService.js";
import { parseLocalDate } from "../../utils/dates.js";
import { normalizeLanguage, translateMany } from "../../utils/translator.js";
import PDFDocument from "pdfkit";
import { EMAIL_LOGO_URL } from "../../utils/emailTemplates.js";
import {
  bookCitationPattern,
  buildLocalizedReference,
  localizeBookName,
  localizeReferenceText,
  localizeStudyBookMentions,
  studyBookNamePattern,
} from "../bible/bookNames.js";
import { protectUiText } from "../text-to-text-translation/ui-pack-translation.js";
import { localizeTagLabels, splitTags } from "../../utils/localizedTags.js";
import { localizeStudiedWordGroups } from "../strongs/studiedWordTranslation.js";

const JOURNAL_ENTRY_TEXT_FIELDS = [
  "title",
  "content",
  "observations",
  "prayers",
  "gratitude",
  "learnings",
  "application",
];
const JOURNAL_LIST_TEXT_FIELDS = ["title", "content"];
const citationPattern = bookCitationPattern();
const studyCitationPattern = new RegExp(`${citationPattern.source}|${studyBookNamePattern().source}`, "giu");

const getTranslationTimeoutMs = () => {
  const value = Number.parseInt(process.env.JOURNAL_TRANSLATION_TIMEOUT_MS, 10);
  return Number.isInteger(value) && value > 0 ? value : 6000;
};

const localizeJournalEntries = async (
  records,
  requestedLanguage,
  textFields = JOURNAL_ENTRY_TEXT_FIELDS,
  singleCard = false,
) => {
  const language = normalizeLanguage(requestedLanguage ?? "en");
  const isList = Array.isArray(records);
  const entries = (isList ? records : [records])
    .filter(Boolean)
    .map((entry) => ({ ...entry, contentLanguage: "en" }));
  const tagsByEntry = entries.map(entry => splitTags(entry.tags));
  const pendingTagLabels = localizeTagLabels(tagsByEntry.flat(), language);
  const pendingWords = localizeStudiedWordGroups(entries.map(entry => entry.strongsWords), language);
  const bookTitles = new Set();
  for (const entry of entries) {
    // Lab titles are generated from the session reference. Keep the label
    // available for the app's journal copy rather than machine-translating it.
    if (entry.source === "exegesis-lab" && /^Exegesis:\s/i.test(entry.title || "")) {
      bookTitles.add(entry);
      continue;
    }
    if (entry.bookName && entry.title &&
        localizeBookName(entry.title, "en") === localizeBookName(entry.bookName, "en")) {
      entry.title = localizeBookName(entry.bookName, language);
      bookTitles.add(entry);
    }
  }

  if (language.toLowerCase() !== "en") {
    const values = [];
    const fields = [];
    entries.forEach((entry) => {
      textFields.forEach((field) => {
        if (field === "title" && bookTitles.has(entry)) return;
        if (typeof entry[field] === "string" && entry[field].trim()) {
          const pattern = entry.source === "exegesis-lab" ? studyCitationPattern : citationPattern;
          const protectedText = protectUiText(entry[field], pattern);
          values.push(protectedText.text);
          fields.push([entry, field, protectedText]);
        }
      });
    });
    if (values.length > 0) {
      // Journal lists can contain hundreds of long entries. A slow provider must
      // not hold the request open, so the response uses canonical English after
      // a short budget while the translation keeps warming the cache.
      let timeout;
      const translated = await Promise.race([
        translateMany(values, language, {
          throwOnFailure: true,
          retryUnchanged: true,
          qualityRetry: true,
          ...(singleCard ? { rejectUntranslated: true } : {}),
        }).catch(() => null),
        new Promise((resolve) => {
          timeout = setTimeout(() => resolve(null), singleCard ? 24000 : getTranslationTimeoutMs());
        }),
      ]).finally(() => clearTimeout(timeout));

      if (Array.isArray(translated)) {
        const failedEntries = new Set();
        const restored = fields.map(([entry, field, protectedText], index) => {
          const value = protectedText && protectedText.text !== entry[field]
            ? protectedText.restore(translated[index])
            : translated[index];
          if (typeof value !== "string" || !value.trim()) failedEntries.add(entry);
          return value;
        });
        fields.forEach(([entry, field], index) => {
          if (!failedEntries.has(entry)) entry[field] = restored[index];
        });
        entries.forEach((entry) => {
          if (!failedEntries.has(entry)) entry.contentLanguage = language;
        });
      }
    } else {
      entries.forEach((entry) => {
        entry.contentLanguage = language;
      });
    }
  }

  const [tagLabels, studiedWords] = await Promise.all([pendingTagLabels, pendingWords]);
  entries.forEach((entry, index) => {
    if (tagsByEntry[index].length) {
      entry.displayTags = tagsByEntry[index].map(tag => tagLabels.get(tag));
      entry.displayTagLanguage = language;
    }
    if (entry.bookName) entry.displayReference = buildLocalizedReference(entry, language);
    if (studiedWords[index].length) {
      entry.displayStrongsWords = studiedWords[index];
      entry.displayStrongsWordsLanguage = language;
    }
    for (const field of textFields) {
      if (typeof entry[field] === "string") {
        entry[field] = localizeReferenceText(entry[field], language);
        if (entry.source === "exegesis-lab") {
          entry[field] = localizeStudyBookMentions(entry[field], language);
        }
      }
    }
  });
  return isList ? entries : entries[0] ?? null;
};


export const createJournalEntry = async (data, userId) => {
  const {
    title,
    content,
    observations,
    bookName,
    chapter,
    verseNumber,
    category,
    mood,
    prayers,
    gratitude,
    learnings,
    application,
    isPublished,
    isFavorite,
    tags,
    strongsWords,  // JSON: [{ strongsId, surfaceText, lemma }]
    strongsIds,    // Comma-separated: "H7225,G26,G2889"
    source,        // "manual" | "exegesis-lab"
  } = data;

  if (!content) {
    return { returnCode: 400, returnMessage: "Content is required" };
  }

  const journalEntry = await prisma.journalEntry.create({
    data: {
      userId,
      title,
      content,
      observations: observations || null,
      bookName: bookName || null,
      chapter: chapter ? BigInt(chapter) : null,
      verseNumber: verseNumber ? BigInt(verseNumber) : null,
      category: category || "general",
      mood: mood || null,
      prayers: prayers || null,
      gratitude: gratitude || null,
      learnings: learnings || null,
      application: application || null,
      isPublished: isPublished || false,
      isFavorite: isFavorite || false,
      strongsWords: strongsWords || null,
      strongsIds: strongsIds || null,
      source: source || 'manual',
      tags: tags || null,
      createdBy: userId,
    },
  });

  return {
    returnCode: 200,
    returnMessage: "Journal entry created successfully",
    returnData: serializeBigInt(journalEntry),
  };
};

export const updateJournalEntry = async (data, userId) => {
  const {
    id,
    title,
    content,
    observations,
    bookName,
    chapter,
    verseNumber,
    category,
    mood,
    prayers,
    gratitude,
    learnings,
    application,
    isPublished,
    isFavorite,
    tags,
    strongsWords,
    strongsIds,
    source,
  } = data;

  if (!id) {
    return { returnCode: 400, returnMessage: "Journal entry ID is required" };
  }

  const existing = await prisma.journalEntry.findFirst({
    where: { id: BigInt(id), userId },
  });

  if (!existing) {
    return { returnCode: 404, returnMessage: "Journal entry not found" };
  }

  const updateData = {};
  if (title !== undefined) updateData.title = title;
  if (content !== undefined) updateData.content = content;
  if (observations !== undefined) updateData.observations = observations;
  if (bookName !== undefined) updateData.bookName = bookName;
  if (chapter !== undefined) updateData.chapter = chapter ? BigInt(chapter) : null;
  if (verseNumber !== undefined) updateData.verseNumber = verseNumber ? BigInt(verseNumber) : null;
  if (category !== undefined) updateData.category = category;
  if (mood !== undefined) updateData.mood = mood;
  if (prayers !== undefined) updateData.prayers = prayers;
  if (gratitude !== undefined) updateData.gratitude = gratitude;
  if (learnings !== undefined) updateData.learnings = learnings;
  if (application !== undefined) updateData.application = application;
  if (isPublished !== undefined) updateData.isPublished = isPublished;
  if (isFavorite !== undefined) updateData.isFavorite = isFavorite;
  if (tags !== undefined) updateData.tags = tags;
  if (strongsWords !== undefined) updateData.strongsWords = strongsWords;
  if (strongsIds !== undefined) updateData.strongsIds = strongsIds;
  if (source !== undefined) updateData.source = source;

  updateData.updatedBy = userId;

  const journalEntry = await prisma.journalEntry.update({
    where: { id: BigInt(id) },
    data: updateData,
  });

  return {
    returnCode: 200,
    returnMessage: "Journal entry updated successfully",
    returnData: serializeBigInt(journalEntry),
  };
};

export const deleteJournalEntry = async (data, userId) => {
  const { id } = data;
  if (!id) {
    return { returnCode: 400, returnMessage: "Journal entry ID is required" };
  }
  if (!userId) {
    return { returnCode: 401, returnMessage: "Unauthorized" };
  }

  // Ownership is part of the delete predicate rather than a separate lookup.
  // A caller can therefore only ever remove entries they own, even when the
  // entry is published and readable by everyone through the discovery feed.
  const result = await prisma.journalEntry.deleteMany({
    where: { id: BigInt(id), userId },
  });

  if (!result.count) {
    return { returnCode: 404, returnMessage: "Journal entry not found" };
  }

  return { returnCode: 200, returnMessage: "Journal entry deleted successfully" };
};

export const getJournalEntry = async (data, userId) => {
  const { id, lang, raw } = data;
  if (!id) {
    return { returnCode: 400, returnMessage: "Journal entry ID is required" };
  }

  const journalEntry = await cache.getOrSet(
    'journal',
    `entry:${userId}:${id}`,
    () =>
      prisma.journalEntry.findFirst({
        where: {
          id: BigInt(id),
          OR: [
            { userId }, // Own entry
            { isPublished: true }, // Public entry from any user
          ],
        },
        // The author is shown on the detail screen. Only public profile fields
        // are selected so a shared entry never leaks private account data.
        include: {
          user: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              username: true,
            },
          },
        },
      }),
    60,
  );

  if (!journalEntry) {
    return { returnCode: 404, returnMessage: "Journal entry not found" };
  }

  const entryPayload = raw === true
    ? journalEntry
    : await localizeJournalEntries(journalEntry, lang);

  return {
    returnCode: 200,
    returnMessage: "Journal entry fetched successfully",
    // Ownership is evaluated on the server so clients can hide mutating
    // actions for published entries that belong to another reader. The
    // mutation endpoints still scope every write by userId — this flag is a
    // UI hint, never an authorization decision.
    returnData: serializeBigInt({
      ...entryPayload,
      isOwner: journalEntry.userId === userId,
    }),
  };
};

export const getAllJournalEntries = async (data, userId) => {
  const {
    search,
    category,
    bookName,
    tag,
    isFavorite,
    isPublished,
    startDate,
    endDate,
    strongsId,
    source,
    page = 1,
    pageSize = 20,
    sort = "newest",
    lang,
  } = data;

  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 20, 50);
  const offset = (pageNum - 1) * pageSizeNum;
  const orderBy = sort === "oldest"
    ? { createdOn: "asc" }
    : sort === "updated"
      ? { updatedOn: "desc" }
      : { createdOn: "desc" };

  const whereClause = { userId };

  if (search) {
    whereClause.OR = [
      { title: { contains: search, mode: "insensitive" } },
      { content: { contains: search, mode: "insensitive" } },
      { observations: { contains: search, mode: "insensitive" } },
      { tags: { contains: search, mode: "insensitive" } },
    ];
  }

  if (category) whereClause.category = category;
  if (bookName) whereClause.bookName = bookName;
  if (tag) whereClause.tags = { contains: tag, mode: "insensitive" };
  if (isFavorite !== undefined) whereClause.isFavorite = isFavorite;
  if (isPublished !== undefined) whereClause.isPublished = isPublished;
  if (source) whereClause.source = source;
  if (strongsId) {
    whereClause.strongsIds = { contains: strongsId, mode: "insensitive" };
  }

  if (startDate || endDate) {
    whereClause.createdOn = {};
    if (startDate) whereClause.createdOn.gte = parseLocalDate(startDate);
    if (endDate) whereClause.createdOn.lte = parseLocalDate(endDate);
  }

  const [entries, totalCount] = await Promise.all([
    prisma.journalEntry.findMany({
      where: whereClause,
      skip: offset,
      take: pageSizeNum,
      orderBy: [orderBy, { id: sort === "oldest" ? "asc" : "desc" }],
      // The author name is shown on journal cards. Select only public profile
      // fields so the list never exposes account data.
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
          },
        },
      },
    }),
    prisma.journalEntry.count({ where: whereClause }),
  ]);

  const totalPages = Math.ceil(totalCount / pageSizeNum);
  const hasNext = pageNum < totalPages;
  const hasPrevious = pageNum > 1;

  const localizedEntries = await localizeJournalEntries(
    entries,
    lang,
    JOURNAL_LIST_TEXT_FIELDS,
    pageSizeNum === 1,
  );

  return {
    returnCode: 200,
    returnMessage: "Journal entries fetched successfully",
    returnData: serializeBigInt({
      // This list is always scoped to the authenticated user.
      entries: localizedEntries.map((entry) => ({ ...entry, isOwner: true })),
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
      hasNext,
      hasPrevious,
    }),
  };
};

export const getJournalEntriesByVerse = async (data, userId) => {
  const { bookName, chapter, verseNumber, lang } = data;

  if (!bookName || !chapter || !verseNumber) {
    return { returnCode: 400, returnMessage: "bookName, chapter, and verseNumber are required" };
  }

  const entries = await prisma.journalEntry.findMany({
    where: {
      userId,
      bookName,
      chapter: BigInt(chapter),
      verseNumber: BigInt(verseNumber),
    },
    orderBy: { createdOn: "desc" },
  });

  return {
    returnCode: 200,
    returnMessage: "Journal entries for verse fetched successfully",
    returnData: serializeBigInt(
      (await localizeJournalEntries(entries, lang)).map((entry) => ({
        ...entry,
        isOwner: true,
      })),
    ),
  };
};

export const toggleFavorite = async (data, userId) => {
  const { id } = data;
  if (!id) {
    return { returnCode: 400, returnMessage: "Journal entry ID is required" };
  }

  const existing = await prisma.journalEntry.findFirst({
    where: { id: BigInt(id), userId },
  });

  if (!existing) {
    return { returnCode: 404, returnMessage: "Journal entry not found" };
  }

  const journalEntry = await prisma.journalEntry.update({
    where: { id: BigInt(id) },
    data: { isFavorite: !existing.isFavorite },
  });

  return {
    returnCode: 200,
    returnMessage: journalEntry.isFavorite ? "Added to favorites" : "Removed from favorites",
    returnData: serializeBigInt(journalEntry),
  };
};

export const getJournalStats = async (userId, lang = "en") => {
  const stats = await cache.getOrSet(
    'journal',
    `stats:${userId}`,
    async () => {
      const [
        totalEntries,
        favoriteCount,
        categoryBreakdown,
        recentEntries,
        entriesThisMonth,
        entriesThisWeek,
      ] = await Promise.all([
        prisma.journalEntry.count({ where: { userId } }),
        prisma.journalEntry.count({ where: { userId, isFavorite: true } }),
        prisma.journalEntry.groupBy({
          by: ["category"],
          where: { userId },
          _count: { id: true },
        }),
        prisma.journalEntry.findMany({
          where: { userId },
          take: 5,
          orderBy: { createdOn: "desc" },
          select: {
            id: true,
            title: true,
            category: true,
            createdOn: true,
            bookName: true,
            chapter: true,
            verseNumber: true,
          },
        }),
        prisma.journalEntry.count({
          where: {
            userId,
            createdOn: {
              gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
            },
          },
        }),
        prisma.journalEntry.count({
          where: {
            userId,
            createdOn: {
              gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
            },
          },
        }),
      ]);

      return {
        totalEntries,
        favoriteCount,
        categoryBreakdown: categoryBreakdown.map((c) => ({
          category: c.category,
          count: c._count.id,
        })),
        recentEntries,
        entriesThisMonth,
        entriesThisWeek,
      };
    },
    60,
  );

  const localizedStats = {
    ...stats,
    recentEntries: await localizeJournalEntries(stats.recentEntries, lang),
  };

  return {
    returnCode: 200,
    returnMessage: "Journal stats fetched successfully",
    returnData: serializeBigInt(localizedStats),
  };
};

export const createJournalPrompt = async (data, userId) => {
  const { prompt, category, description, order, isActive, bookName, chapter, verseNumber } = data;

  if (!prompt) {
    return { returnCode: 400, returnMessage: "Prompt is required" };
  }

  const journalPrompt = await prisma.journalPrompt.create({
    data: {
      prompt,
      category: category || "general",
      description,
      order: order || 0,
      isActive: isActive !== undefined ? isActive : true,
      bookName: bookName || null,
      chapter: chapter ? BigInt(chapter) : null,
      verseNumber: verseNumber ? BigInt(verseNumber) : null,
      createdBy: userId,
    },
  });

  return {
    returnCode: 200,
    returnMessage: "Journal prompt created successfully",
    returnData: serializeBigInt(journalPrompt),
  };
};

export const getJournalPrompts = async (data) => {
  const { category, isActive, bookName, chapter, ids } = data || {};
  const lang = normalizeLanguage(data?.lang ?? "en");

  const whereClause = {};
  if (category) whereClause.category = category;
  if (isActive !== undefined) whereClause.isActive = isActive;
  if (bookName) whereClause.bookName = bookName;
  if (chapter) whereClause.chapter = BigInt(chapter);
  if (ids && Array.isArray(ids) && ids.length > 0) {
    whereClause.id = { in: ids.map((id) => BigInt(id)) };
  }

  // Build a cache key from filters since prompts are shared across all users
  const filterKey = [category, isActive, bookName, chapter]
    .filter((v) => v !== undefined && v !== null)
    .join(':');

  const prompts = await cache.getOrSet(
    'journal',
    `prompts:${filterKey || 'all'}`,
    () =>
      prisma.journalPrompt.findMany({
        where: whereClause,
        orderBy: [{ order: "asc" }, { createdOn: "desc" }],
      }),
    300,
  );

  const localizedPrompts = prompts.map((prompt) => ({ ...prompt }));
  if (lang.toLowerCase() !== "en") {
    const values = [];
    const fields = [];
    localizedPrompts.forEach((prompt) => {
      ["prompt", "description"].forEach((field) => {
        if (typeof prompt[field] === "string") {
          values.push(prompt[field]);
          fields.push([prompt, field]);
        }
      });
    });
    if (values.length > 0) {
      const translated = await translateMany(values, lang);
      fields.forEach(([prompt, field], index) => {
        prompt[field] = translated[index];
      });
    }
  }

  return {
    returnCode: 200,
    returnMessage: "Journal prompts fetched successfully",
    returnData: serializeBigInt(localizedPrompts),
  };
};

export const updateJournalPrompt = async (data, userId) => {
  const { id, prompt, category, description, order, isActive, bookName, chapter, verseNumber } = data;

  if (!id) {
    return { returnCode: 400, returnMessage: "Prompt ID is required" };
  }

  const existing = await prisma.journalPrompt.findFirst({
    where: { id: BigInt(id) },
  });

  if (!existing) {
    return { returnCode: 404, returnMessage: "Journal prompt not found" };
  }

  const updateData = {};
  if (prompt !== undefined) updateData.prompt = prompt;
  if (category !== undefined) updateData.category = category;
  if (description !== undefined) updateData.description = description;
  if (order !== undefined) updateData.order = order;
  if (isActive !== undefined) updateData.isActive = isActive;
  if (bookName !== undefined) updateData.bookName = bookName || null;
  if (chapter !== undefined) updateData.chapter = chapter ? BigInt(chapter) : null;
  if (verseNumber !== undefined) updateData.verseNumber = verseNumber ? BigInt(verseNumber) : null;

  const patch = changedFields(existing, updateData);
  const journalPrompt = Object.keys(patch).length ? await prisma.journalPrompt.update({
    where: { id: BigInt(id) },
    data: patch,
  }) : existing;

  return {
    returnCode: 200,
    returnMessage: "Journal prompt updated successfully",
    returnData: serializeBigInt(journalPrompt),
  };
};

export const deleteJournalPrompt = async (data) => {
  const { id } = data;
  if (!id) {
    return { returnCode: 400, returnMessage: "Prompt ID is required" };
  }

  await prisma.journalPrompt.delete({
    where: { id: BigInt(id) },
  });

  return { returnCode: 200, returnMessage: "Journal prompt deleted successfully" };
};

export const createJournalTemplate = async (data, userId) => {
  const { name, description, category, prompts, isDefault } = data;

  if (!name || !prompts || !Array.isArray(prompts)) {
    return { returnCode: 400, returnMessage: "Name and prompts array are required" };
  }

  if (isDefault) {
    await prisma.journalTemplate.updateMany({
      where: { isDefault: true },
      data: { isDefault: false },
    });
  }

  const template = await prisma.journalTemplate.create({
    data: {
      name,
      description,
      category: category || "general",
      promptsJson: JSON.stringify(prompts),
      isActive: true,
      isDefault: isDefault || false,
      createdBy: userId,
    },
  });

  return {
    returnCode: 200,
    returnMessage: "Journal template created successfully",
    returnData: serializeBigInt(template),
  };
};

export const getJournalTemplates = async (data) => {
  const { category, isActive } = data || {};
  const lang = normalizeLanguage(data?.lang ?? "en");

  const whereClause = {};
  if (category) whereClause.category = category;
  if (isActive !== undefined) whereClause.isActive = isActive;

  // Build a cache key from filters since templates are shared across all users
  const filterKey = [category, isActive]
    .filter((v) => v !== undefined && v !== null)
    .join(':');

  const templates = await cache.getOrSet(
    'journal',
    `templates:${filterKey || 'all'}`,
    () =>
      prisma.journalTemplate.findMany({
        where: whereClause,
        orderBy: { createdOn: "desc" },
      }),
    300,
  );

  const parsed = templates.map((t) => ({
    ...t,
    prompts: t.promptsJson ? JSON.parse(t.promptsJson) : [],
  }));

  if (lang.toLowerCase() !== "en") {
    const values = [];
    const fields = [];
    parsed.forEach((template) => {
      ["name", "description"].forEach((field) => {
        if (typeof template[field] === "string") {
          values.push(template[field]);
          fields.push([template, field]);
        }
      });
      if (Array.isArray(template.prompts)) {
        template.prompts.forEach((prompt, index) => {
          if (typeof prompt === "string") {
            values.push(prompt);
            fields.push([template.prompts, index]);
          }
        });
      }
    });
    if (values.length > 0) {
      const translated = await translateMany(values, lang);
      fields.forEach(([record, field], index) => {
        record[field] = translated[index];
      });
    }
  }

  return {
    returnCode: 200,
    returnMessage: "Journal templates fetched successfully",
    returnData: serializeBigInt(parsed),
  };
};

export const deleteJournalTemplate = async (data) => {
  const { id } = data;
  if (!id) {
    return { returnCode: 400, returnMessage: "Template ID is required" };
  }

  await prisma.journalTemplate.delete({
    where: { id: BigInt(id) },
  });

  return { returnCode: 200, returnMessage: "Journal template deleted successfully" };
};

export const getUserJournalEntriesForAdmin = async (data, adminId) => {
  const {
    userId,
    search,
    category,
    page = 1,
    pageSize = 20,
    all = false,
    lang,
    isPublished,
  } = data;

  const pageNum = parseInt(page) || 1;
  const pageSizeNum = all ? undefined : Math.min(parseInt(pageSize) || 20, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  const whereClause = {};
  if (userId) whereClause.userId = userId;
  if (search) {
    whereClause.OR = [
      { title: { contains: search, mode: "insensitive" } },
      { content: { contains: search, mode: "insensitive" } },
    ];
  }
  if (category) whereClause.category = category;
  if (typeof isPublished === "boolean") whereClause.isPublished = isPublished;

  const [entries, totalCount] = await Promise.all([
    prisma.journalEntry.findMany({
      where: whereClause,
      ...(all ? {} : { skip: offset, take: pageSizeNum }),
      orderBy: { createdOn: "desc" },
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
            email: true,
          },
        },
      },
    }),
    prisma.journalEntry.count({ where: whereClause }),
  ]);

  const totalPages = all ? 1 : Math.ceil(totalCount / pageSizeNum);
  const hasNext = pageNum < totalPages;
  const hasPrevious = pageNum > 1;

  return {
    returnCode: 200,
    returnMessage: "User journal entries fetched successfully",
    returnData: serializeBigInt({
      entries: data.listPreview === true
        ? await localizeListPreviews(entries, lang, 'journal')
        : await localizeJournalEntries(entries, lang),
      totalCount,
      page: pageNum,
      pageSize: all ? totalCount : pageSizeNum,
      totalPages,
      hasNext,
      hasPrevious,
    }),
  };

};

export const getJournalEntryForAdmin = async (data, adminId) => {
  const { id, lang } = data;
  if (!id) return { returnCode: 400, returnMessage: "Journal entry ID is required" };

  const entry = await prisma.journalEntry.findUnique({
    where: { id: BigInt(id) },
    include: {
      user: {
        select: { id: true, firstName: true, lastName: true, username: true, email: true },
      },
    },
  });

  if (!entry) return { returnCode: 404, returnMessage: "Journal entry not found" };
  return {
    returnCode: 200,
    returnMessage: "Journal entry fetched successfully",
    returnData: serializeBigInt(await localizeJournalEntries(entry, lang)),
  };
};

export const setJournalEntryPublicationForAdmin = async (data, adminId) => {
  const { id, isPublished } = data;
  if (!id || typeof isPublished !== "boolean") {
    return { returnCode: 400, returnMessage: "id and isPublished are required" };
  }

  const existing = await prisma.journalEntry.findUnique({
    where: { id: BigInt(id) },
  });

  if (!existing) {
    return { returnCode: 404, returnMessage: "Journal entry not found" };
  }

  const entry = await prisma.journalEntry.update({
    where: { id: BigInt(id) },
    data: {
      isPublished,
      updatedBy: adminId,
    },
    include: {
      user: {
        select: {
          id: true,
          firstName: true,
          lastName: true,
          username: true,
          email: true,
        },
      },
    },
  });

  return {
    returnCode: 200,
    returnMessage: isPublished ? "Journal entry approved" : "Journal entry unpublished",
    returnData: serializeBigInt(entry),
  };

};

export const deleteJournalEntryForAdmin = async (data, adminId) => {
  const { id } = data;
  if (!id) return { returnCode: 400, returnMessage: "Journal entry ID is required" };

  const existing = await prisma.journalEntry.findUnique({ where: { id: BigInt(id) } });
  if (!existing) return { returnCode: 404, returnMessage: "Journal entry not found" };

  await prisma.journalEntry.delete({ where: { id: BigInt(id) } });
  return { returnCode: 200, returnMessage: "Journal entry deleted successfully" };
};

// ── Verse text helper ────────────────────────────────────────────────────────

const VERSE_TRANSLATION_DISPLAY = {
  Berean: 'Berean Standard Bible',
  BSB: 'Berean Standard Bible',
  KJV: 'King James Version',
  NIV: 'New International Version',
  ESV: 'English Standard Version',
  NASB: 'New American Standard Bible',
  NKJV: 'New King James Version',
  NLT: 'New Living Translation',
  CSB: 'Christian Standard Bible',
  WEB: 'World English Bible',
};

const JOURNAL_EXPORT_COPY = {
  ledgerTitle: "Legacy Ledger",
  archiveSubtitle: "Exegesis - Personal Study Archive",
  personalJournal: "Personal Journal",
  generated: "Generated",
  generatedBy: "Generated by Exegesis Project Bible App",
  totalEntries: "Total Entries",
  entry: "Entry",
  date: "Date",
  mood: "Mood",
  scripture: "Scripture",
  passage: "Passage",
  source: "Source",
  category: "Category",
  privacy: "Privacy",
  title: "Title",
  journal: "Journal",
  observations: "Observations",
  gratitude: "Gratitude",
  learnings: "Learnings",
  prayer: "Prayer",
  prayerRequests: "Prayer Requests",
  application: "Application",
  strongsWords: "Strong's Words Studied",
  tags: "Tags",
  public: "Public",
  private: "Private",
  manual: "Manual",
  exegesisLab: "Exegesis Lab",
  general: "General",
  study: "Study",
  reflection: "Reflection",
};

const JOURNAL_EXPORT_LOCALES = {
  ar: "ar-SA", as: "as-IN", bn: "bn-BD", de: "de-DE", doi: "doi-IN",
  el: "el-GR", en: "en-US", es: "es-ES", fil: "fil-PH", fr: "fr-FR",
  gu: "gu-IN", hi: "hi-IN", id: "id-ID", it: "it-IT", ja: "ja-JP",
  kn: "kn-IN", ko: "ko-KR", kok: "kok-IN", mai: "mai-IN", ml: "ml-IN",
  mni: "mni-IN", mr: "mr-IN", ne: "ne-NP", or: "or-IN", pa: "pa-IN",
  pl: "pl-PL", pt: "pt-PT", ro: "ro-RO", ru: "ru-RU", sa: "sa-IN",
  sat: "sat-IN", sd: "sd-PK", sw: "sw-KE", ta: "ta-IN", te: "te-IN",
  tr: "tr-TR", uk: "uk-UA", ur: "ur-PK", zh: "zh-CN",
};

const JOURNAL_FONT_FAMILIES = {
  ar: "Noto Sans Arabic", ur: "Noto Sans Arabic", sd: "Noto Sans Arabic",
  as: "Noto Sans Bengali", bn: "Noto Sans Bengali",
  doi: "Noto Sans Devanagari", hi: "Noto Sans Devanagari",
  kok: "Noto Sans Devanagari", mai: "Noto Sans Devanagari",
  mr: "Noto Sans Devanagari", ne: "Noto Sans Devanagari",
  sa: "Noto Sans Devanagari", gu: "Noto Sans Gujarati",
  kn: "Noto Sans Kannada", ml: "Noto Sans Malayalam",
  mni: "Noto Sans Meetei Mayek", or: "Noto Sans Oriya",
  pa: "Noto Sans Gurmukhi", sat: "Noto Sans Ol Chiki",
  ta: "Noto Sans Tamil", te: "Noto Sans Telugu",
  ja: "Noto Sans JP", ko: "Noto Sans KR", zh: "Noto Sans SC",
};

const journalFontCache = new Map();

export const getJournalExportCopy = async (requestedLanguage) => {
  const language = normalizeLanguage(requestedLanguage ?? "en");
  const entries = Object.entries(JOURNAL_EXPORT_COPY);
  if (language.toLowerCase() === "en") return { ...JOURNAL_EXPORT_COPY };
  const translated = await translateMany(entries.map(([, value]) => value), language);
  return Object.fromEntries(
    entries.map(([key, value], index) => [key, translated[index] || value]),
  );
};

const getJournalExportLocale = (language) =>
  JOURNAL_EXPORT_LOCALES[language.toLowerCase()] || language || "en-US";

const getJournalCategoryLabel = (category, copy) =>
  copy[category] || category || copy.general;

const getJournalFontFamily = (language) =>
  JOURNAL_FONT_FAMILIES[language.toLowerCase()] || "Noto Sans";

const fetchJournalFont = async (url) => {
  if (!journalFontCache.has(url)) {
    journalFontCache.set(url, fetch(url, {
      signal: AbortSignal.timeout(15000),
    }).then(async (response) => {
      if (!response.ok) throw new Error(`Font request failed with ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    }));
  }
  return journalFontCache.get(url);
};

export const configureJournalPdfFonts = async (doc, language) => {
  if (language.toLowerCase() === "en") {
    return { regular: "Helvetica", bold: "Helvetica-Bold", italic: "Helvetica-Oblique" };
  }
  try {
    const family = getJournalFontFamily(language);
    const fontName = family.replace(/\s+/g, "");
    const directory = fontName.toLowerCase();
    const baseUrl = `https://raw.githubusercontent.com/google/fonts/main/ofl/${directory}`;
    const candidates = [
      `${baseUrl}/${fontName}%5Bwdth,wght%5D.ttf`,
      `${baseUrl}/${fontName}%5Bwght%5D.ttf`,
    ];
    let font;
    for (const url of candidates) {
      try {
        font = await fetchJournalFont(url);
        break;
      } catch {
        // Font families use either weight-only or width-and-weight variables.
      }
    }
    if (!font) throw new Error(`No variable font found for ${family}`);
    doc.registerFont("Journal-Regular", font);
    doc.registerFont("Journal-Bold", font);
    return {
      regular: "Journal-Regular",
      bold: "Journal-Bold",
      italic: "Journal-Regular",
    };
  } catch (error) {
    console.warn(`[journal] Could not load Unicode PDF font for ${language}:`, error.message);
    return { regular: "Helvetica", bold: "Helvetica-Bold", italic: "Helvetica-Oblique" };
  }
};

async function getVerseTextWithTranslation(bookName, chapter, verseNumber) {
  try {
    const result = await prisma.searchIndex.findFirst({
      where: {
        bookName,
        chapter: Number(chapter),
        verse: Number(verseNumber),
      },
      orderBy: { id: 'asc' },
      select: { verseText: true, translation: true },
    });
    if (!result) return null;
    const displayName = VERSE_TRANSLATION_DISPLAY[result.translation] || result.translation;
    return { text: result.verseText, translation: result.translation, translationName: displayName };
  } catch {
    return null;
  }
}

// ── Export Functions ─────────────────────────────────────────────────────────

export const exportAllEntries = async (userId, format, ids, requestedLanguage = "en") => {
  const whereClause = { userId };
  if (ids && Array.isArray(ids) && ids.length > 0) {
    whereClause.id = { in: ids.map((id) => BigInt(id)) };
  }
  const entries = await prisma.journalEntry.findMany({
    where: whereClause,
    orderBy: { createdOn: "desc" },
  });

  const serialized = serializeBigInt(entries);

  if (format === 'json') {
    const jsonContent = JSON.stringify(serialized, null, 2);
    const base64 = Buffer.from(jsonContent).toString('base64');
    return {
      returnCode: 200,
      returnData: {
        content: base64,
        filename: `legacy-ledger-${new Date().toISOString().split('T')[0]}.json`,
        mimeType: 'application/json',
        entryCount: serialized.length,
      },
    };
  }

  if (format === 'pdf') {
    const language = normalizeLanguage(requestedLanguage ?? "en");
    const locale = getJournalExportLocale(language);
    const copy = await getJournalExportCopy(language);
    const localizedEntries = await localizeJournalEntries(serialized, language);
    const verseLookups = localizedEntries
      .filter(e => e.bookName && e.chapter && e.verseNumber)
      .map(e => ({ bookName: e.bookName, chapter: Number(e.chapter), verse: Number(e.verseNumber), key: `${e.bookName}|${e.chapter}|${e.verseNumber}` }));
    const uniqueLookups = [];
    const seen = new Set();
    for (const v of verseLookups) {
      if (!seen.has(v.key)) { seen.add(v.key); uniqueLookups.push(v); }
    }
    const verseResults = await Promise.all(
      uniqueLookups.map(v => getVerseTextWithTranslation(v.bookName, v.chapter, v.verse))
    );
    if (language.toLowerCase() !== "en") {
      const verseTexts = verseResults.filter(Boolean).map(result => result.text);
      const translatedVerses = await translateMany(verseTexts, language);
      let translatedIndex = 0;
      verseResults.forEach((result) => {
        if (result) result.text = translatedVerses[translatedIndex++];
      });
    }
    const verseMap = {};
    uniqueLookups.forEach((v, i) => { verseMap[v.key] = verseResults[i]; });

    const doc = new PDFDocument({ margin: 50 });
    const buffers = [];
    doc.on('data', chunk => buffers.push(chunk));
    const fonts = await configureJournalPdfFonts(
      doc,
      language,
    );

    doc.fontSize(28).font(fonts.bold).text(copy.ledgerTitle, { align: 'center' });
    doc.fontSize(14).font(fonts.regular).fillColor('#666666').text(copy.archiveSubtitle, { align: 'center' });
    doc.moveDown(0.5);
    doc.fontSize(12).fillColor('#999999').text(`${copy.generated}: ${new Date().toLocaleDateString(locale, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}`, { align: 'center' });
    doc.moveDown(0.3);
    doc.fontSize(12).fillColor('#999999').text(`${copy.totalEntries}: ${localizedEntries.length}`, { align: 'center' });
    doc.moveDown(1.5);

    const lineY = doc.y;
    doc.moveTo(50, lineY).lineTo(545, lineY).strokeColor('#CCCCCC').stroke();
    doc.moveDown(1);

    localizedEntries.forEach((entry, idx) => {
      const entryNum = idx + 1;
      const catColor = entry.category === 'study' ? '#3B82F6' : entry.category === 'prayer' ? '#8B5CF6' : entry.category === 'gratitude' ? '#F59E0B' : entry.category === 'reflection' ? '#10B981' : entry.category === 'application' ? '#EF4444' : '#6B7280';

      if (doc.y > 620) doc.addPage();

      doc.fontSize(18).font(fonts.bold).fillColor('#333333').text(`${copy.entry} #${entryNum}`, { continued: false });
      doc.moveDown(0.2);

      const dateStr = new Date(entry.createdOn).toLocaleDateString(locale, { weekday: 'short', year: 'numeric', month: 'long', day: 'numeric' });
      doc.fontSize(12).font(fonts.regular).fillColor('#888888').text(dateStr);
      doc.moveDown(0.1);

      if (entry.mood) {
        const moodLabel = entry.mood.charAt(0).toUpperCase() + entry.mood.slice(1);
        doc.fontSize(12).font(fonts.regular).fillColor('#8B5CF6').text(`${copy.mood}: ${moodLabel}`);
        doc.moveDown(0.05);
      }

      const ref = entry.displayReference;
      if (ref) {
        doc.fontSize(12).font(fonts.italic).fillColor('#555555').text(`${copy.scripture}: ${ref}`);
        doc.moveDown(0.1);
      }

      // ── Verse text with translation ──
      const vKey = entry.bookName && entry.chapter && entry.verseNumber ? `${entry.bookName}|${entry.chapter}|${entry.verseNumber}` : null;
      const vInfo = vKey ? verseMap[vKey] : null;
      if (vInfo) {
        doc.fontSize(12).font(fonts.italic).fillColor('#666666')
          .text(`\u201C${vInfo.text}\u201D`, { lineGap: 4, align: 'justify' });
        doc.fontSize(12).font(fonts.regular).fillColor('#999999')
          .text(`\u2014 ${ref} (${vInfo.translationName})`);
        doc.moveDown(0.15);
      }

      doc.fontSize(12).font(fonts.regular).fillColor(catColor).text(`${copy.category}: ${getJournalCategoryLabel(entry.category, copy)}  |  ${copy.source}: ${entry.source === 'exegesis-lab' ? copy.exegesisLab : copy.manual}  |  ${copy.privacy}: ${entry.isPublished ? copy.public : copy.private}`);
      doc.moveDown(0.1);

      if (entry.title) {
        doc.moveDown(0.1);
        doc.fontSize(14).font(fonts.bold).fillColor('#333333').text(entry.title);
        doc.moveDown(0.15);
      }

      if (entry.content) {
        doc.fontSize(12).font(fonts.regular).fillColor('#444444').text(entry.content, { align: 'left', lineGap: 6 });
        doc.moveDown(0.3);
      }

      if (entry.observations) {
        if (doc.y > 620) doc.addPage();
        doc.fontSize(12).font(fonts.bold).fillColor('#333333').text(copy.observations);
        doc.fontSize(12).font(fonts.regular).fillColor('#555555').text(entry.observations, { lineGap: 5 });
        doc.moveDown(0.25);
      }

      if (entry.gratitude) {
        if (doc.y > 620) doc.addPage();
        doc.fontSize(12).font(fonts.bold).fillColor('#333333').text(copy.gratitude);
        doc.fontSize(12).font(fonts.regular).fillColor('#555555').text(entry.gratitude, { lineGap: 5 });
        doc.moveDown(0.25);
      }

      if (entry.learnings) {
        if (doc.y > 620) doc.addPage();
        doc.fontSize(12).font(fonts.bold).fillColor('#333333').text(copy.learnings);
        doc.fontSize(12).font(fonts.regular).fillColor('#555555').text(entry.learnings, { lineGap: 5 });
        doc.moveDown(0.25);
      }

      if (entry.prayers) {
        if (doc.y > 620) doc.addPage();
        doc.fontSize(12).font(fonts.bold).fillColor('#333333').text(copy.prayer);
        doc.fontSize(12).font(fonts.regular).fillColor('#555555').text(entry.prayers, { lineGap: 5 });
        doc.moveDown(0.25);
      }

      if (entry.application) {
        if (doc.y > 620) doc.addPage();
        doc.fontSize(12).font(fonts.bold).fillColor('#333333').text(copy.application);
        doc.fontSize(12).font(fonts.regular).fillColor('#555555').text(entry.application, { lineGap: 5 });
        doc.moveDown(0.25);
      }

      if (entry.displayStrongsWords?.length) {
        doc.fontSize(12).font(fonts.bold).fillColor('#333333').text(`${copy.strongsWords}:`);
        doc.moveDown(0.15);
        entry.displayStrongsWords.forEach(w => {
          doc.fontSize(12).font(fonts.regular).fillColor('#555555').text(`  \u2022 ${w.displayLabel || w.surfaceText || w.strongsId} (${w.strongsId})${w.lemma ? ` \u2014 ${w.lemma}` : ''}`);
        });
        doc.moveDown(0.25);
      }

      if (entry.displayTags?.length) {
        const label = entry.displayTags.map(t => `#${t}`).join('  ');
        doc.fontSize(12).font(fonts.regular).fillColor('#888888').text(label);
        doc.moveDown(0.25);
      }

      if (idx < localizedEntries.length - 1) {
        const sepY = doc.y;
        doc.moveTo(80, sepY).lineTo(520, sepY).strokeColor('#E0E0E0').stroke();
        doc.moveDown(1);
      }
    });

    return new Promise((resolve) => {
      doc.on('end', () => {
        const pdfBuffer = Buffer.concat(buffers);
        const base64 = pdfBuffer.toString('base64');
        resolve({
          returnCode: 200,
          returnData: {
            content: base64,
            filename: `legacy-ledger-${new Date().toISOString().split('T')[0]}.pdf`,
            mimeType: 'application/pdf',
            entryCount: serialized.length,
          },
        });
      });
      doc.end();
    });
  }

  // Default: txt format
  const [tagLabels, studiedWords] = await Promise.all([
    localizeTagLabels(serialized.flatMap(entry => splitTags(entry.tags)), requestedLanguage),
    localizeStudiedWordGroups(serialized.map(entry => entry.strongsWords), requestedLanguage),
  ]);
  const lines = [];
  lines.push('╔══════════════════════════════════╗');
  lines.push('       EXEGESIS PROJECT LEGACY LEDGER');
  lines.push('╚══════════════════════════════════╛');
  lines.push('               EXPORT');
  lines.push('');
  lines.push(`Generated: ${new Date().toLocaleDateString()}`);
  lines.push(`Total Entries: ${serialized.length}`);
  lines.push('');

  serialized.forEach((entry, idx) => {
    lines.push('────────────────────────────────────────────────────────────────────────────────┛');
    lines.push(`Entry #${idx + 1}`);
    lines.push('───────');
    lines.push(`Date: ${new Date(entry.createdOn).toLocaleDateString()}`);
    if (entry.mood) {
      lines.push(`Mood: ${entry.mood.charAt(0).toUpperCase() + entry.mood.slice(1)}`);
    }
    if (entry.bookName) lines.push(`Passage: ${buildLocalizedReference(entry, requestedLanguage)}`);
    lines.push(`Source: ${entry.source || 'manual'}`);
    lines.push(`Category: ${entry.category}`);
    lines.push(`Privacy: ${entry.isPublished ? 'Public' : 'Private'}`);
    lines.push('');
    if (entry.title) lines.push(`Title: ${entry.title}`);
    lines.push('');
    if (entry.content) lines.push(entry.content);
    lines.push('');
    if (entry.observations) {
      lines.push('Observations:');
      lines.push(entry.observations);
      lines.push('');
    }
    if (entry.gratitude) {
      lines.push('Gratitude:');
      lines.push(entry.gratitude);
      lines.push('');
    }
    if (entry.learnings) {
      lines.push('Learnings:');
      lines.push(entry.learnings);
      lines.push('');
    }
    if (entry.prayers) {
      lines.push('Prayer:');
      lines.push(entry.prayers);
      lines.push('');
    }
    if (entry.application) {
      lines.push('Application:');
      lines.push(entry.application);
      lines.push('');
    }
    if (studiedWords[idx].length) {
      lines.push('Studied Strong\'s Words:');
      studiedWords[idx].forEach(w => {
        lines.push(`  \u2022 ${w.displayLabel || w.surfaceText || w.strongsId} (${w.strongsId})${w.lemma ? ` - ${w.lemma}` : ''}`);
      });
      lines.push('');
    }
    if (entry.tags) {
      lines.push(`Tags: ${splitTags(entry.tags).map(tag => tagLabels.get(tag)).join(', ')}`);
      lines.push('');
    }
  });

  const textContent = lines.join('\n');
  const base64 = Buffer.from(textContent).toString('base64');
  return {
    returnCode: 200,
    returnData: {
      content: base64,
      filename: `legacy-ledger-${new Date().toISOString().split('T')[0]}.txt`,
      mimeType: 'text/plain',
      entryCount: serialized.length,
    },
  };
};

export const exportOneEntry = async (id, userId, format, requestedLanguage = "en") => {
  if (!id) {
    return { returnCode: 400, returnMessage: "Journal entry ID is required" };
  }

  const entry = await prisma.journalEntry.findFirst({
    where: {
      id: BigInt(id),
      OR: [
        { userId },
        { isPublished: true },
      ],
    },
  });

  if (!entry) {
    return { returnCode: 404, returnMessage: "Journal entry not found" };
  }

  const serialized = serializeBigInt(entry);

  if (format === 'json') {
    const base64 = Buffer.from(JSON.stringify(serialized, null, 2)).toString('base64');
    const slug = (entry.bookName || 'entry').toLowerCase().replace(/\s+/g, '-');
    return {
      returnCode: 200,
      returnData: {
        content: base64,
        filename: `${slug}-${new Date(entry.createdOn).toISOString().split('T')[0]}.json`,
        mimeType: 'application/json',
      },
    };
  }

  if (format === 'pdf') {
    const language = normalizeLanguage(requestedLanguage ?? "en");
    const locale = getJournalExportLocale(language);
    const copy = await getJournalExportCopy(language);
    const pdfEntry = await localizeJournalEntries(serialized, language);
    const verseInfo = entry.bookName && entry.chapter && entry.verseNumber
      ? await getVerseTextWithTranslation(entry.bookName, entry.chapter, entry.verseNumber)
      : null;
    if (verseInfo && language.toLowerCase() !== "en") {
      [verseInfo.text] = await translateMany([verseInfo.text], language);
    }

    const doc = new PDFDocument({ margin: 50, info: { Title: copy.ledgerTitle, Author: 'Exegesis Bible App' } });
    const buffers = [];
    doc.on('data', chunk => buffers.push(chunk));
    const fonts = await configureJournalPdfFonts(
      doc,
      language,
    );

    const catColor = entry.category === 'study' ? '#3B82F6' : entry.category === 'prayer' ? '#8B5CF6' : entry.category === 'gratitude' ? '#F59E0B' : entry.category === 'reflection' ? '#10B981' : entry.category === 'application' ? '#EF4444' : '#6B7280';

    const bottomY = () => doc.page.height - 40;
    const marginX = 50;
    const marginRight = 50;
    const contentWidth = doc.page.width - marginX - marginRight;

    // Helper: section divider
    const sectionDivider = () => {
      doc.moveTo(marginX, doc.y).lineTo(doc.page.width - marginRight, doc.y).strokeColor('#E5E7EB').stroke();
    };

    // Helper: section header with accent bar
    const sectionHeader = ({ label, color }) => {
      doc.moveDown(0.6);
      if (doc.y > bottomY() - 50) doc.addPage();
      doc.roundedRect(marginX, doc.y + 2, 3, 18, 1.5).fillColor(color).fill();
      doc.fontSize(12).font(fonts.bold).fillColor('#1F2937').text(label, marginX + 12, doc.y - 2);
      doc.moveDown(0.4);
    };

    // Helper: body text
    const bodyText = (text) => {
      doc.fontSize(12).font(fonts.regular).fillColor('#374151').text(text, { lineGap: 7, align: 'justify', paragraphGap: 5 });
    };

    // Write footer on the current page before a page transition
    const writeFooter = () => {
      const fy = doc.page.maxY() - doc.currentLineHeight(true);
      if (doc.y > doc.page.margins.top + 30 && doc.y < fy) {
        doc.save();
        doc.fontSize(12).font(fonts.regular).fillColor('#9CA3AF');
        doc.text(copy.generatedBy, marginX, fy, { align: 'center', width: contentWidth, lineBreak: false });
        doc.restore();
      }
    };
    const origAddPage = doc.addPage.bind(doc);
    doc.addPage = (...args) => { writeFooter(); return origAddPage(...args); };

    // Helper: add a page (monkey-patched above will write footer automatically)

    const headerY = 35;

    // ── Header with logo ──
    try {
      const response = await fetch(EMAIL_LOGO_URL, { signal: AbortSignal.timeout(5000) });
      if (response.ok) {
        const logo = Buffer.from(await response.arrayBuffer());
        doc.image(logo, marginX, headerY, { width: 48 });
      }
    } catch (e) {}
    doc.x = marginX + 65;

    doc.fontSize(26).font(fonts.bold).fillColor('#1F2937').text(copy.ledgerTitle);
    doc.moveDown(0.1);
    doc.fontSize(12).font(fonts.regular).fillColor('#9CA3AF').text(copy.personalJournal);
    doc.moveDown(0.5);
    sectionDivider();
    doc.moveDown(0.6);

    // ── Title ──
    if (pdfEntry.title) {
      doc.fontSize(18).font(fonts.bold).fillColor('#1F2937').text(pdfEntry.title);
      doc.moveDown(0.3);
    }

    // ── Metadata chips ──
    const dateStr = new Date(pdfEntry.createdOn).toLocaleDateString(locale, { weekday: 'short', year: 'numeric', month: 'long', day: 'numeric' });
    doc.fontSize(12).font(fonts.regular).fillColor('#6B7280').text(dateStr);
    if (pdfEntry.mood) {
      const moodLabel = pdfEntry.mood.charAt(0).toUpperCase() + pdfEntry.mood.slice(1);
      doc.fontSize(12).font(fonts.regular).fillColor('#8B5CF6').text(`${copy.mood}: ${moodLabel}`);
    }
    if (pdfEntry.displayReference) {
      doc.fontSize(12).font(fonts.italic).fillColor(catColor).text(pdfEntry.displayReference);
    }

    const catLabel = getJournalCategoryLabel(pdfEntry.category, copy);
    const sourceLabel = pdfEntry.source === 'exegesis-lab' ? copy.exegesisLab : copy.manual;
    const privacyLabel = pdfEntry.isPublished ? copy.public : copy.private;
    const privacyColor = pdfEntry.isPublished ? '#10B981' : '#EF4444';

    doc.moveDown(0.2);
    doc.fontSize(12).font(fonts.regular).fillColor('#6B7280');
    doc.text(catLabel, { continued: true });
    doc.fillColor('#9CA3AF').text(`  |  ${sourceLabel}  |  `, { continued: true });
    doc.fillColor(privacyColor).text(privacyLabel);
    doc.moveDown(0.6);

    // ── Scripture Quote ──
    if (verseInfo) {
      sectionHeader({ label: copy.scripture, color: '#3B82F6' });
      doc.fontSize(12).font(fonts.italic).fillColor('#4B5563')
        .text(`\u201C${verseInfo.text}\u201D`, { lineGap: 8, align: 'justify' });
      doc.moveDown(0.15);
      doc.fontSize(12).font(fonts.regular).fillColor('#9CA3AF')
        .text(`\u2014 ${pdfEntry.displayReference} (${verseInfo.translationName})`);
      doc.moveDown(0.4);
    }

    // ── Journal Entry content ──
    if (pdfEntry.content) {
      sectionHeader({ label: copy.journal, color: catColor });
      bodyText(pdfEntry.content);
      doc.moveDown(0.3);
    }

    // ── Observations ──
    if (pdfEntry.observations) {
      sectionHeader({ label: copy.observations, color: '#0EA5E9' });
      bodyText(pdfEntry.observations);
      doc.moveDown(0.2);
    }

    // ── Gratitude ──
    if (pdfEntry.gratitude) {
      sectionHeader({ label: copy.gratitude, color: '#F59E0B' });
      bodyText(pdfEntry.gratitude);
      doc.moveDown(0.2);
    }

    // ── Learnings ──
    if (pdfEntry.learnings) {
      sectionHeader({ label: copy.learnings, color: '#3B82F6' });
      bodyText(pdfEntry.learnings);
      doc.moveDown(0.2);
    }

    // ── Application ──
    if (pdfEntry.application) {
      sectionHeader({ label: copy.application, color: '#10B981' });
      bodyText(pdfEntry.application);
      doc.moveDown(0.2);
    }

    // ── Prayer Requests ──
    if (pdfEntry.prayers) {
      sectionHeader({ label: copy.prayerRequests, color: '#8B5CF6' });
      bodyText(pdfEntry.prayers);
      doc.moveDown(0.2);
    }

    // ── Strong's Words ──
    if (pdfEntry.displayStrongsWords?.length) {
      sectionHeader({ label: copy.strongsWords, color: '#6B7280' });
      pdfEntry.displayStrongsWords.forEach(w => {
        const label = w.displayLabel || w.surfaceText || w.strongsId || '';
        const id = w.strongsId ? ` (${w.strongsId})` : '';
        const lemma = w.lemma ? ` \u2014 ${w.lemma}` : '';
        doc.fontSize(12).font(fonts.regular).fillColor('#4B5563').text(`  \u2022 ${label}${id}${lemma}`);
      });
      doc.moveDown(0.1);
    }

    // ── Tags ──
    if (pdfEntry.displayTags?.length) {
      sectionHeader({ label: copy.tags, color: '#6B7280' });
      const tags = pdfEntry.displayTags;
      const tagFontSize = 12;
      const tagPaddingX = 7;
      const tagPaddingY = 4;
      const tagGap = 5;
      const tagColor = '#6B7280';
      const tagBg = '#F3F4F6';
      let x = marginX;
      const startY = doc.y;
      doc.y = startY;
      tags.forEach((tag) => {
        const label = `#${tag}`;
        const textWidth = doc.widthOfString(label, { fontSize: tagFontSize, font: fonts.regular });
        const chipWidth = textWidth + tagPaddingX * 2;
        const chipHeight = tagFontSize + tagPaddingY * 2 + 2;
        if (x + chipWidth > doc.page.width - marginRight && x > marginX) {
          x = marginX;
          doc.y += chipHeight + tagGap;
          if (doc.y > bottomY() - 20) doc.addPage();
        }
        doc.roundedRect(x, doc.y, chipWidth, chipHeight, 4).fillColor(tagBg).fill();
        doc.fontSize(tagFontSize).font(fonts.bold).fillColor(tagColor)
          .text(label, x + tagPaddingX, doc.y + tagPaddingY, { lineBreak: false });
        x += chipWidth + tagGap;
      });
      doc.moveDown(1.2);
    }

    // ── Final divider ──
    doc.moveDown(1);
    writeFooter();
    sectionDivider();

    const slug = (entry.bookName || 'entry').toLowerCase().replace(/\s+/g, '-');
    return new Promise((resolve) => {
      doc.on('end', () => {
        const pdfBuffer = Buffer.concat(buffers);
        resolve({
          returnCode: 200,
          returnData: {
            content: pdfBuffer.toString('base64'),
            filename: `${slug}-${new Date(entry.createdOn).toISOString().split('T')[0]}.pdf`,
            mimeType: 'application/pdf',
          },
        });
      });
      doc.end();
    });
  }

  // Default: txt format
  const lines = [];
  lines.push('╔═══ EXEGESIS PROJECT LEGACY LEDGER ═══╗');
  lines.push('');
  lines.push(`Date: ${new Date(entry.createdOn).toLocaleDateString()}`);
  if (entry.mood) {
    lines.push(`Mood: ${entry.mood.charAt(0).toUpperCase() + entry.mood.slice(1)}`);
  }
  if (entry.bookName) lines.push(`Passage: ${buildLocalizedReference(entry, requestedLanguage)}`);
  lines.push(`Source: ${entry.source || 'manual'}`);
  lines.push(`Category: ${entry.category}`);
  lines.push(`Privacy: ${entry.isPublished ? 'Public' : 'Private'}`);
  lines.push('');
  if (entry.title) lines.push(`Title: ${entry.title}`);
  lines.push('');
  if (entry.content) lines.push(entry.content);
  lines.push('');
  if (entry.observations) {
    lines.push('Observations:');
    lines.push(entry.observations);
    lines.push('');
  }
  if (entry.gratitude) {
    lines.push('Gratitude:');
    lines.push(entry.gratitude);
    lines.push('');
  }
  if (entry.learnings) {
    lines.push('Learnings:');
    lines.push(entry.learnings);
    lines.push('');
  }
  if (entry.prayers) {
    lines.push('Prayer:');
    lines.push(entry.prayers);
    lines.push('');
  }
  if (entry.application) {
    lines.push('Application:');
    lines.push(entry.application);
    lines.push('');
  }
  const [studiedWords] = await localizeStudiedWordGroups([entry.strongsWords], requestedLanguage);
  if (studiedWords.length) {
    lines.push('Studied Strong\'s Words:');
    studiedWords.forEach(w => {
      lines.push(`  \u2022 ${w.displayLabel || w.surfaceText || w.strongsId} (${w.strongsId})${w.lemma ? ` - ${w.lemma}` : ''}`);
    });
    lines.push('');
  }
  if (entry.tags) {
    const tags = splitTags(entry.tags);
    const labels = await localizeTagLabels(tags, requestedLanguage);
    lines.push(`Tags: ${tags.map(tag => labels.get(tag)).join(', ')}`);
    lines.push('');
  }
  lines.push('\u2014 Saved from Exegesis Project Legacy Ledger \u2014');

  const base64 = Buffer.from(lines.join('\n')).toString('base64');
  const slug = (entry.bookName || 'entry').toLowerCase().replace(/\s+/g, '-');
  return {
    returnCode: 200,
    returnData: {
      content: base64,
      filename: `${slug}-${new Date(entry.createdOn).toISOString().split('T')[0]}.txt`,
      mimeType: 'text/plain',
    },
  };
};

export const toggleJournalLike = async (data, userId) => {
  const { entryId } = data;

  if (!entryId) {
    return { returnCode: 400, returnMessage: "Journal entry ID is required" };
  }

  const entry = await prisma.journalEntry.findUnique({
    where: { id: BigInt(entryId) },
    select: { id: true, isPublished: true },
  });

  if (!entry) {
    return { returnCode: 404, returnMessage: "Journal entry not found" };
  }

  if (!entry.isPublished) {
    return { returnCode: 400, returnMessage: "Cannot like a private entry" };
  }

  const existing = await prisma.journalLike.findUnique({
    where: { entryId_userId: { entryId: BigInt(entryId), userId } },
  });

  if (existing) {
    await prisma.journalLike.delete({
      where: { id: existing.id },
    });
  } else {
    await prisma.journalLike.create({
      data: { entryId: BigInt(entryId), userId },
    });
  }

  const likeCount = await prisma.journalLike.count({
    where: { entryId: BigInt(entryId) },
  });

  return {
    returnCode: 200,
    returnMessage: existing ? "Like removed" : "Like added",
    returnData: { liked: !existing, likeCount },
  };
};

export const getPublicEntries = async (data, userId) => {
  const {
    search,
    bookName,
    category,
    tag,
    startDate,
    endDate,
    page = 1,
    pageSize = 20,
    lang,
  } = data;

  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 20, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  const whereClause = {
    isPublished: true,
  };

  if (search) {
    whereClause.OR = [
      { title: { contains: search, mode: "insensitive" } },
      { content: { contains: search, mode: "insensitive" } },
      { observations: { contains: search, mode: "insensitive" } },
      { tags: { contains: search, mode: "insensitive" } },
    ];
  }

  if (bookName) whereClause.bookName = bookName;
  if (category) whereClause.category = category;
  if (tag) whereClause.tags = { contains: tag, mode: "insensitive" };

  if (startDate || endDate) {
    whereClause.createdOn = {};
    if (startDate) whereClause.createdOn.gte = parseLocalDate(startDate);
    if (endDate) whereClause.createdOn.lte = parseLocalDate(endDate);
  }

  const [entries, totalCount] = await Promise.all([
    prisma.journalEntry.findMany({
      where: whereClause,
      skip: offset,
      take: pageSizeNum,
      orderBy: [{ createdOn: "desc" }, { id: "desc" }],
      include: {
        user: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            username: true,
          },
        },
        _count: {
          select: { likes: true },
        },
        likes: {
          where: { userId },
          select: { id: true },
          take: 1,
        },
      },
    }),
    prisma.journalEntry.count({ where: whereClause }),
  ]);

  const totalPages = Math.ceil(totalCount / pageSizeNum);
  const hasNext = pageNum < totalPages;

  // Attach liked, likeCount and ownership to each entry. The discovery feed
  // includes entries from every reader, so the UI must only offer mutating
  // actions when the signed-in reader owns the entry.
  const enriched = entries.map((e) => ({
    ...e,
    liked: e.likes.length > 0,
    likeCount: e._count.likes,
    isOwner: e.userId === userId,
    _count: undefined,
    likes: undefined,
  }));

  return {
    returnCode: 200,
    returnMessage: "Public entries fetched successfully",
    returnData: serializeBigInt({
      entries: await localizeJournalEntries(
        enriched,
        lang,
        JOURNAL_LIST_TEXT_FIELDS,
        pageSizeNum === 1,
      ),
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      totalPages,
      hasNext,
    }),
  };
};

export const searchEntriesByStrongs = async (data, userId) => {
  const { strongsId, page = 1, pageSize = 20, lang } = data;

  if (!strongsId) {
    return { returnCode: 400, returnMessage: "strongsId is required" };
  }

  const pageNum = parseInt(page) || 1;
  const pageSizeNum = Math.min(parseInt(pageSize) || 20, 50);
  const offset = (pageNum - 1) * pageSizeNum;

  const whereClause = {
    userId,
    strongsIds: { contains: strongsId, mode: "insensitive" },
  };

  const [entries, totalCount] = await Promise.all([
    prisma.journalEntry.findMany({
      where: whereClause,
      skip: offset,
      take: pageSizeNum,
      orderBy: { createdOn: "desc" },
    }),
    prisma.journalEntry.count({ where: whereClause }),
  ]);

  const totalPages = Math.ceil(totalCount / pageSizeNum);
  const hasNext = pageNum < totalPages;

  return {
    returnCode: 200,
    returnData: serializeBigInt({
      entries: (await localizeJournalEntries(entries, lang)).map((entry) => ({
        ...entry,
        isOwner: true,
      })),
      totalCount,
      page: pageNum,
      pageSize: pageSizeNum,
      hasNext,
    }),
  };
};

import { cache } from "../../services/cacheService.js";
import { prisma } from "../../config/db.js";
import { normalizeLanguage, translateMany } from "../../utils/translator.js";
import {
  deleteJournalEntry,
  getAllJournalEntries,
  getJournalEntry,
  getJournalExportCopy,
  getJournalPrompts,
  getJournalTemplates,
  getUserJournalEntriesForAdmin,
  toggleFavorite,
  updateJournalEntry,
} from "./service.js";

jest.mock("../../config/db.js", () => ({
  prisma: {
    strongsDictionary: { findMany: jest.fn() },
    journalEntry: {
      findMany: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
  },
}));

jest.mock("url", () => ({ fileURLToPath: jest.fn((value) => value) }));

jest.mock("../../services/cacheService.js", () => ({
  cache: { getOrSet: jest.fn() },
}));

jest.mock("../../utils/translator.js", () => ({
  normalizeLanguage: jest.fn((lang) => typeof lang === "string" ? lang : "en"),
  translateMany: jest.fn(),
}));

describe("journal public content translation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    translateMany.mockImplementation(async (texts, lang) =>
      texts.map((text) => text.startsWith("Bible study tag: [")
        ? text.replace("[", `[${lang}:`) : `${lang}:${text}`),
    );
  });

  test("translates only prompt prose and preserves canonical records and metadata", async () => {
    const source = [{
      id: 12n,
      prompt: "What did you learn?",
      description: "Reflect on the passage.",
      category: "study",
      bookName: "John",
      chapter: 3n,
      verseNumber: 16n,
      order: 4,
      isActive: true,
      createdBy: "admin-1",
      createdOn: new Date("2026-01-02T00:00:00.000Z"),
      updatedBy: "admin-2",
    }];
    cache.getOrSet.mockResolvedValue(source);

    const result = await getJournalPrompts({ lang: "es", category: "study" });

    expect(normalizeLanguage).toHaveBeenCalledWith("es");
    expect(translateMany).toHaveBeenCalledWith([
      "What did you learn?",
      "Reflect on the passage.",
    ], "es");
    expect(result.returnData).toEqual([{
      ...source[0],
      id: 12,
      chapter: 3,
      verseNumber: 16,
      createdOn: "2026-01-02T00:00:00.000Z",
      prompt: "es:What did you learn?",
      description: "es:Reflect on the passage.",
    }]);
    expect(source[0].prompt).toBe("What did you learn?");
    expect(source[0].description).toBe("Reflect on the passage.");
  });

  test("translates template prose and parsed string prompts without changing promptsJson", async () => {
    const source = [{
      id: 9n,
      name: "Daily reflection",
      description: "A short daily template.",
      category: "reflection",
      promptsJson: JSON.stringify(["Give thanks", null, "Apply the passage"]),
      isActive: true,
      isDefault: false,
      createdBy: "admin-1",
      createdOn: new Date("2026-02-03T00:00:00.000Z"),
    }];
    cache.getOrSet.mockResolvedValue(source);

    const result = await getJournalTemplates({ lang: "fr" });

    expect(translateMany).toHaveBeenCalledWith([
      "Daily reflection",
      "A short daily template.",
      "Give thanks",
      "Apply the passage",
    ], "fr");
    expect(result.returnData[0]).toEqual({
      ...source[0],
      id: 9,
      createdOn: "2026-02-03T00:00:00.000Z",
      name: "fr:Daily reflection",
      description: "fr:A short daily template.",
      prompts: ["fr:Give thanks", null, "fr:Apply the passage"],
    });
    expect(result.returnData[0].promptsJson).toBe(source[0].promptsJson);
    expect(source[0].name).toBe("Daily reflection");
  });

  test("defaults both reads to English without invoking translation", async () => {
    cache.getOrSet
      .mockResolvedValueOnce([{ prompt: "Canonical", description: null }])
      .mockResolvedValueOnce([{
        name: "Canonical template",
        description: null,
        promptsJson: '["Canonical prompt"]',
      }]);

    const prompts = await getJournalPrompts({});
    const templates = await getJournalTemplates();

    expect(normalizeLanguage).toHaveBeenNthCalledWith(1, "en");
    expect(normalizeLanguage).toHaveBeenNthCalledWith(2, "en");
    expect(translateMany).not.toHaveBeenCalled();
    expect(prompts.returnData[0].prompt).toBe("Canonical");
    expect(templates.returnData[0]).toMatchObject({
      name: "Canonical template",
      promptsJson: '["Canonical prompt"]',
      prompts: ["Canonical prompt"],
    });
  });

  test("localizes journal entry prose without mutating the cached source", async () => {
    const source = {
      id: 21n,
      title: "A faithful day",
      content: "I learned to trust God.",
      prayers: "Give me wisdom.",
      gratitude: null,
      learnings: "Patience matters.",
      application: "Listen first.",
      tags: "faith,trust",
      category: "reflection",
      bookName: "John",
      createdOn: new Date("2026-03-04T00:00:00.000Z"),
    };
    cache.getOrSet.mockResolvedValue(source);

    const result = await getJournalEntry({ id: 21, lang: "hi" }, "user-1");

    expect(translateMany).toHaveBeenCalledWith([
      "A faithful day",
      "I learned to trust God.",
      "Give me wisdom.",
      "Patience matters.",
      "Listen first.",
    ], "hi", { throwOnFailure: true, retryUnchanged: true, qualityRetry: true });
    expect(translateMany).toHaveBeenCalledWith(["Bible study tag: [faith]", "Bible study tag: [trust]"], "hi",
      { source: "auto", preferGoogle: true, qualityRetry: true });
    expect(result.returnData).toMatchObject({
      id: 21,
      title: "hi:A faithful day",
      content: "hi:I learned to trust God.",
      contentLanguage: "hi",
      category: "reflection",
      bookName: "John",
      tags: "faith,trust",
      displayTags: ["hi:faith", "hi:trust"],
      displayTagLanguage: "hi",
    });
    expect(source.title).toBe("A faithful day");
    expect(source).not.toHaveProperty("contentLanguage");
  });

  test("translates card copy and tag labels when listing journal entries", async () => {
    prisma.journalEntry.findMany.mockResolvedValue([{
      id: 31n,
      title: "A faithful day",
      content: "I learned to trust God.",
      prayers: "Give me wisdom.",
      gratitude: "Thank you.",
      learnings: "Patience matters.",
      application: "Listen first.",
      tags: "faith,trust",
      createdOn: new Date("2026-03-04T00:00:00.000Z"),
    }]);
    prisma.journalEntry.count.mockResolvedValue(1);

    const result = await getAllJournalEntries(
      { page: 1, pageSize: 20, lang: "fr" },
      "user-1",
    );

    expect(translateMany).toHaveBeenCalledWith(
      ["A faithful day", "I learned to trust God."],
      "fr",
      { throwOnFailure: true, retryUnchanged: true, qualityRetry: true },
    );
    expect(result.returnData.entries[0]).toMatchObject({
      title: "fr:A faithful day",
      content: "fr:I learned to trust God.",
      prayers: "Give me wisdom.",
      contentLanguage: "fr",
      tags: "faith,trust",
      displayTags: ["fr:faith", "fr:trust"],
    });
  });

  test("protects mixed-language citations and keeps the entry's scripture metadata canonical", async () => {
    const source = {
      id: 34n, bookName: "John", chapter: 3n, verseNumber: 16n,
      title: "Read Juan 3:16",
      content: "Mark and I read 창세기1:1 and 1 Jn. 2:3–5 (BSB).",
      observations: "See Genesis 15:6.",
    };
    cache.getOrSet.mockResolvedValue(source);
    const result = await getJournalEntry({ id: 34, lang: "es" }, "user-1");
    expect(translateMany.mock.calls[0][0]).toEqual([
      "Read ZXQPH0QXZ",
      "Mark and I read ZXQPH0QXZ and ZXQPH1QXZ (BSB).",
      "See ZXQPH0QXZ.",
    ]);
    expect(result.returnData).toMatchObject({
      title: "es:Read Juan 3:16",
      content: "es:Mark and I read Génesis 1:1 and 1 Juan 2:3–5 (BSB).",
      observations: "es:See Génesis 15:6.",
      bookName: "John", chapter: 3, verseNumber: 16, displayReference: "Juan 3:16",
    });
    expect(source.observations).toBe("See Genesis 15:6.");
  });

  test("localizes citations even when a provider drops a protected reference", async () => {
    cache.getOrSet.mockResolvedValue({
      id: 35n, bookName: "Génesis", title: "Génesis",
      content: "Read Genesis 15:6 and ask Mark.",
    });
    translateMany.mockResolvedValueOnce(["A translation without the citation."]);
    const result = await getJournalEntry({ id: 35, lang: "ko" }, "user-1");
    expect(result.returnData).toMatchObject({
      title: "창세기", content: "Read 창세기 15:6 and ask Mark.",
      contentLanguage: "en", bookName: "Génesis", displayReference: "창세기",
    });
  });

  test("returns context-aware studied-word labels without changing the saved words", async () => {
    const words = [
      { surfaceText: "LORD", strongsId: "H3068", lemma: "יְהוָה" },
      { surfaceText: "want", strongsId: "H02637", lemma: "חָסֵר" },
      { surfaceText: "alone", strongsId: "h905a" },
      { surfaceText: "λόγος", strongsId: "G3056", lemma: "λόγος" },
    ];
    const strongsWords = JSON.stringify(words);
    cache.getOrSet.mockResolvedValue({ id: 37n, strongsWords });
    prisma.strongsDictionary.findMany.mockResolvedValue([
      { strongsId: "H3068", shortDefinition: "the proper name of God" },
      { strongsId: "H2637", shortDefinition: "to lack, to be without" },
      { strongsId: "H0905A", shortDefinition: "by oneself" },
    ]);
    translateMany.mockResolvedValueOnce(["성경 단어: [여호와]", "성경 단어: [부족하다]", "성경 단어: [홀로]"]);
    const result = await getJournalEntry({ id: 37, lang: "ko" }, "user-1");
    expect(translateMany.mock.calls[0][0]).toEqual([
      "Bible word (the proper name of God): [Jehovah]",
      "Bible word (to lack, to be without): [to lack]",
      "Bible word (by oneself): [alone]",
    ]);
    expect(prisma.strongsDictionary.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { strongsId: { in: expect.arrayContaining(["H0905A", "H905A", "H2637"]) } },
    }));
    expect(result.returnData).toMatchObject({
      strongsWords,
      displayStrongsWordsLanguage: "ko",
      displayStrongsWords: [
        { ...words[0], displayLabel: "여호와" },
        { ...words[1], displayLabel: "부족하다" },
        { ...words[2], displayLabel: "홀로" },
        words[3],
      ],
    });
  });

  test("preserves the generated Lab title label and localizes standalone study names", async () => {
    cache.getOrSet.mockResolvedValue({
      id: 36n, source: "exegesis-lab", bookName: "Psalms",
      title: "Exegesis: Psalm 23:1–2", content: "이 psalm은 Mark에게 익숙합니다.",
    });
    const result = await getJournalEntry({ id: 36, lang: "ko" }, "user-1");
    expect(translateMany.mock.calls[0][0]).toEqual(["이 ZXQPH0QXZ은 Mark에게 익숙합니다."]);
    expect(result.returnData).toMatchObject({
      title: "Exegesis: 시편 23:1–2", content: "ko:이 시편은 Mark에게 익숙합니다.",
    });
  });

  test("filters entries by tag and searches observations", async () => {
    prisma.journalEntry.findMany.mockResolvedValue([]);
    prisma.journalEntry.count.mockResolvedValue(0);

    await getAllJournalEntries(
      { page: 1, pageSize: 20, tag: "faith", lang: "en" },
      "user-1",
    );

    expect(prisma.journalEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-1",
          tags: { contains: "faith", mode: "insensitive" },
        },
      }),
    );
  });

  test("searches observations alongside title, content and tags", async () => {
    prisma.journalEntry.findMany.mockResolvedValue([]);
    prisma.journalEntry.count.mockResolvedValue(0);

    await getAllJournalEntries(
      { page: 1, pageSize: 20, search: "grace", lang: "en" },
      "user-1",
    );

    expect(prisma.journalEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-1",
          OR: expect.arrayContaining([
            { observations: { contains: "grace", mode: "insensitive" } },
          ]),
        },
      }),
    );
  });

  test("reports English when journal localization fails", async () => {
    cache.getOrSet.mockResolvedValue({
      id: 23n,
      title: "Canonical title",
      content: "Canonical content",
    });
    translateMany.mockRejectedValueOnce(new Error("offline"));

    const result = await getJournalEntry({ id: 23, lang: "ru" }, "user-1");

    expect(result.returnData).toMatchObject({
      id: 23,
      title: "Canonical title",
      content: "Canonical content",
      contentLanguage: "en",
    });
  });

  test("returns canonical journal content to the editor", async () => {
    const source = {
      id: 22n,
      userId: "user-1",
      title: "Canonical title",
      content: "Canonical content",
    };
    cache.getOrSet.mockResolvedValue(source);

    const result = await getJournalEntry(
      { id: 22, lang: "fr", raw: true },
      "user-1",
    );

    expect(translateMany).not.toHaveBeenCalled();
    expect(result.returnData).toEqual({
      id: 22,
      userId: "user-1",
      title: "Canonical title",
      content: "Canonical content",
      isOwner: true,
    });
  });

  test("marks published entries from other readers as not owned", async () => {
    cache.getOrSet.mockResolvedValue({
      id: 24n,
      userId: "someone-else",
      title: "Shared reflection",
      content: "A published entry",
      isPublished: true,
    });

    const result = await getJournalEntry({ id: 24, lang: "en" }, "user-1");

    expect(result.returnCode).toBe(200);
    expect(result.returnData).toMatchObject({
      id: 24,
      userId: "someone-else",
      isOwner: false,
    });
  });

  test("localizes PDF labels using the requested app language", async () => {
    const copy = await getJournalExportCopy("hi");

    expect(normalizeLanguage).toHaveBeenCalledWith("hi");
    expect(translateMany).toHaveBeenCalledWith(
      expect.arrayContaining([
        "Legacy Ledger",
        "Personal Journal",
        "Generated",
        "Prayer Requests",
        "Public",
        "Private",
      ]),
      "hi",
    );
    expect(copy).toMatchObject({
      ledgerTitle: "hi:Legacy Ledger",
      personalJournal: "hi:Personal Journal",
      generated: "hi:Generated",
      prayerRequests: "hi:Prayer Requests",
      public: "hi:Public",
      private: "hi:Private",
    });
  });

  test("admin journal list paginates, filters publication and localizes rows", async () => {
    prisma.journalEntry.findMany.mockResolvedValue([
      {
        id: 4n,
        title: "Grace",
        content: "Amazing grace",
        isPublished: true,
        createdOn: new Date("2026-01-02T00:00:00.000Z"),
      },
    ]);
    prisma.journalEntry.count.mockResolvedValue(5);

    const result = await getUserJournalEntriesForAdmin(
      { page: 2, pageSize: 4, isPublished: true, lang: "fr" },
      "admin-1",
    );

    expect(prisma.journalEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { isPublished: true },
        skip: 4,
        take: 4,
      }),
    );
    expect(result.returnData).toMatchObject({
      totalCount: 5,
      page: 2,
      pageSize: 4,
      totalPages: 2,
      hasNext: false,
      hasPrevious: true,
    });
    expect(result.returnData.entries[0]).toMatchObject({
      id: 4,
      title: "fr:Grace",
      content: "fr:Amazing grace",
    });
  });
});

describe("journal entry ownership enforcement", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    translateMany.mockImplementation(async (texts, lang) =>
      texts.map((text) => `${lang}:${text}`),
    );
  });

  test("rejects updates from a reader who does not own the entry", async () => {
    prisma.journalEntry.findFirst.mockResolvedValue(null);

    const result = await updateJournalEntry(
      { id: 5, content: "changed" },
      "user-2",
    );

    expect(result.returnCode).toBe(404);
    expect(prisma.journalEntry.findFirst).toHaveBeenCalledWith({
      where: { id: 5n, userId: "user-2" },
    });
    expect(prisma.journalEntry.update).not.toHaveBeenCalled();
  });

  test("rejects deletes from a reader who does not own the entry", async () => {
    prisma.journalEntry.deleteMany.mockResolvedValue({ count: 0 });

    const result = await deleteJournalEntry({ id: 6 }, "user-2");

    expect(result.returnCode).toBe(404);
    expect(prisma.journalEntry.deleteMany).toHaveBeenCalledWith({
      where: { id: 6n, userId: "user-2" },
    });
    expect(prisma.journalEntry.delete).not.toHaveBeenCalled();
  });

  test("deletes only the owner's entry", async () => {
    prisma.journalEntry.deleteMany.mockResolvedValue({ count: 1 });

    const result = await deleteJournalEntry({ id: 8 }, "user-1");

    expect(result.returnCode).toBe(200);
    expect(prisma.journalEntry.deleteMany).toHaveBeenCalledWith({
      where: { id: 8n, userId: "user-1" },
    });
    expect(prisma.journalEntry.delete).not.toHaveBeenCalled();
  });

  test("rejects deletes without an authenticated user", async () => {
    const result = await deleteJournalEntry({ id: 9 }, undefined);

    expect(result.returnCode).toBe(401);
    expect(prisma.journalEntry.deleteMany).not.toHaveBeenCalled();
  });

  test("rejects favorite toggles from a reader who does not own the entry", async () => {
    prisma.journalEntry.findFirst.mockResolvedValue(null);

    const result = await toggleFavorite({ id: 7 }, "user-2");

    expect(result.returnCode).toBe(404);
    expect(prisma.journalEntry.findFirst).toHaveBeenCalledWith({
      where: { id: 7n, userId: "user-2" },
    });
    expect(prisma.journalEntry.update).not.toHaveBeenCalled();
  });

  test("marks the user's own list entries as owned", async () => {
    prisma.journalEntry.findMany.mockResolvedValue([
      {
        id: 8n,
        userId: "user-1",
        title: "Mine",
        content: "My entry",
        createdOn: new Date("2026-03-04T00:00:00.000Z"),
      },
    ]);
    prisma.journalEntry.count.mockResolvedValue(1);

    const result = await getAllJournalEntries({ page: 1, pageSize: 20 }, "user-1");

    expect(result.returnData.entries[0]).toMatchObject({
      id: 8,
      userId: "user-1",
      isOwner: true,
    });
  });
});

jest.mock("../../config/db.js", () => ({
  prisma: {
    $queryRaw: jest.fn(),
    verseExplanation: { findMany: jest.fn(), count: jest.fn(), findUnique: jest.fn() },
    systemUser: { findMany: jest.fn() },
  },
}));
jest.mock("../../modules/bible-translations/service.js", () => ({
  getVerse: jest.fn(),
  getVerses: jest.fn(),
  hasNkjv: jest.fn(),
}));
jest.mock("../../services/cacheService.js", () => ({
  cache: { get: jest.fn(), set: jest.fn(), del: jest.fn(), getOrSet: jest.fn() },
}));
jest.mock("../../utils/translator.js", () => ({
  normalizeLanguage: jest.fn((lang) =>
    typeof lang === "string" ? lang : "en",
  ),
  translateLongText: jest.fn(async (text) => text),
  translateMany: jest.fn(async (texts, lang) =>
    texts.map((text) => `${lang}:${text}`),
  ),
}));
jest.mock("./dailyContentTranslation.js", () => ({
  translateDailyDevotionContent: jest.fn(),
  translateDailyExegesisContent: jest.fn(),
  translateDailyVerseContent: jest.fn(),
}));

import { getAllVersesExplanation, getVerseExplanation, getVerseExplanationForEdit } from "./service.js";
import { prisma } from "../../config/db.js";
import { cache } from "../../services/cacheService.js";
import { getVerses, hasNkjv } from "../bible-translations/service.js";
import { translateMany } from "../../utils/translator.js";
import { invalidateVerseExplanationLists } from "./verseExplanationListCache.js";

const record = () => ({
  id: 7n,
  bookName: "John",
  chapter: 3n,
  verseNumber: 16n,
  bibleVersion: "KJV",
  promptIds: null,
  sortOrder: 430,
  createdBy: "user-1",
  updatedBy: null,
  createdOn: new Date("2026-01-01T00:00:00.000Z"),
  updatedOn: new Date("2026-01-01T00:00:00.000Z"),
  exegesis: {
    explanationText: "God gave his Son",
    applicationText: "Trust him",
  },
  studyMetadata: {},
});

test("looks up editable content by exact reference without translating it", async () => {
  jest.clearAllMocks();
  prisma.verseExplanation.findUnique.mockResolvedValueOnce(record());
  const result = await getVerseExplanationForEdit({ bookName: "John", chapter: 3, verseNumber: 16 });
  expect(result).toMatchObject({ status: 200, data: { id: 7, exegesis: { explanationText: "God gave his Son" } } });
  expect(prisma.verseExplanation.findUnique).toHaveBeenCalledWith(expect.objectContaining({
    where: { bookName_chapter_verseNumber: { bookName: "John", chapter: 3n, verseNumber: 16n } },
  }));
  expect(translateMany).not.toHaveBeenCalled();
});

test("NKJV reads share the hydrated source without changing subsequent BSB or editor reads", async () => {
  const source = { ...record(), bibleVersion: "BSB", wordStudies: [], themes: [], practicalApps: [],
    crossReferences: [], studyMetadata: { takeaways: '["Trust the promise.\\nFurther discussion."]' } };
  const params = { bookName: "John", chapter: 3, verseNumber: 16 };
  cache.getOrSet.mockResolvedValueOnce(source).mockResolvedValueOnce(source).mockResolvedValueOnce(source);
  hasNkjv.mockReturnValueOnce(false).mockReturnValueOnce(true);
  const request = { ...params, bibleVersion: "NKJV" };
  expect((await getVerseExplanation(request)).status).toBe(503);
  expect(getVerses).not.toHaveBeenCalled();
  getVerses.mockImplementation(async version => ({ verses: [{ verseNumber: 16, text: `${version} text` }] }));
  const result = await getVerseExplanation(request);
  expect(result.data).toMatchObject({ bibleVersion: "NKJV", verseText: "NKJV text", takeaways: ["Trust the promise."],
    studyMetadata: { takeaways: ["Trust the promise."] }, generation: { sourceVersion: "BSB" } });
  const original = await getVerseExplanation(params);
  prisma.verseExplanation.findUnique.mockResolvedValueOnce(source);
  const editor = await getVerseExplanationForEdit(request);
  for (const response of [original, editor]) {
    expect(response.data.bibleVersion).toBe("BSB");
    expect(response.data.takeaways).toEqual(["Trust the promise.\nFurther discussion."]);
    expect(response.data.generation).toBeUndefined();
  }
});

test("requires NKJV Scripture even for a study already stored as NKJV", async () => {
  const request = { bookName: "John", chapter: 3, verseNumber: 16, bibleVersion: "NKJV" };
  cache.getOrSet.mockResolvedValueOnce({ ...record(), bibleVersion: "NKJV" }).mockResolvedValueOnce(null);
  hasNkjv.mockReturnValueOnce(false);
  getVerses.mockClear();
  expect((await getVerseExplanation(request)).status).toBe(503);
  expect((await getVerseExplanation(request)).status).toBe(404);
  expect(getVerses).not.toHaveBeenCalled();
});

test.each([["Psalm", "Psalms"], ["Psalms", "Psalm"]])(
  "generates an NKJV explanation for %s when the source is stored as %s",
  async (bookName, storedBook) => {
    const source = { ...record(), bookName: storedBook, chapter: 23n, verseNumber: 1n,
      bibleVersion: "Berean", wordStudies: [], practicalApps: [], crossReferences: [], themes: [] };
    cache.getOrSet.mockImplementationOnce((_namespace, _key, load) => load());
    if (storedBook === "Psalm") {
      cache.getOrSet.mockImplementationOnce((_namespace, _key, load) => load());
      prisma.verseExplanation.findUnique.mockResolvedValueOnce(null);
    }
    prisma.verseExplanation.findUnique.mockResolvedValueOnce(source);
    hasNkjv.mockReturnValueOnce(true);
    getVerses.mockClear();
    getVerses.mockImplementation(async () => ({
      verses: [{ verseNumber: 1, text: "The LORD is my shepherd; I shall not want." }],
    }));
    const result = await getVerseExplanation({ bookName, chapter: 23, verseNumber: 1, bibleVersion: "NKJV" });
    expect(result.data).toMatchObject({ bibleVersion: "NKJV", generation: { sourceVersion: "Berean" } });
    expect(prisma.verseExplanation.findUnique).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { bookName_chapter_verseNumber: { bookName: storedBook, chapter: 23n, verseNumber: 1n } },
    }));
    expect(getVerses.mock.calls).toEqual([["NKJV", "Psalms", 23], ["BSB", "Psalms", 23]]);
  },
);

test("returns localized surface text with its transliteration, canonical heading and Strong’s IDs", async () => {
  const headings = ["Handful – Mela", "Rest –Nachath", "Rest– Nachath", "Rest–Nachath", "Pursuit — Ra'yown", "λόγος"];
  // Use matching dictionary entries: a missing link triggers headword
  // completion, and H5183 is not the ID of either pursuit or λόγος.
  const entries = [["H4393", "מְלֹא"], ...Array(3).fill(["H5183", "נַחַת"]), ["H7475", "רַעְיוֹן"], ["G3056", "λόγος"]];
  const rows = headings.map((surfaceText, index) => ({
    surfaceText, strongsId: entries[index][0],
    strongs: { strongsId: entries[index][0], originalWord: entries[index][1] },
    customDefinition: "A word in Ecclesiastes.",
  }));
  cache.getOrSet.mockResolvedValueOnce({ ...record(), wordStudies: rows, practicalApps: [], crossReferences: [], themes: [] });
  translateMany
    .mockResolvedValueOnce(["Mot biblique : [Poignée]", "Mot biblique : [Repos]", "Repos sans marqueurs", "Mot biblique : [Repos]", "Mot biblique : [Poursuite]", ""])
    .mockResolvedValueOnce(["", "", "Repos", "", "", ""]);
  const result = await getVerseExplanation({ bookName: "Ecclesiastes", chapter: 4, verseNumber: 6, lang: "fr" });
  expect(translateMany).toHaveBeenCalledWith([
    "Bible word (A word in Ecclesiastes.): [Handful]",
    ...Array(3).fill("Bible word (A word in Ecclesiastes.): [Rest]"),
    "Bible word (A word in Ecclesiastes.): [Pursuit]",
    "",
  ], "fr", expect.objectContaining({ preferGoogle: true }));
  const labels = ["Poignée — Mela", ...Array(3).fill("Repos — Nachath"), "Poursuite — Ra'yown", "λόγος"];
  expect(result.data.wordStudies).toEqual(headings.map((heading, index) => expect.objectContaining({
    canonicalSurfaceText: heading, surfaceText: labels[index], displaySurfaceText: labels[index],
    strongsId: rows[index].strongsId, strongsIds: [rows[index].strongsId],
  })));
  expect(rows.map(row => row.surfaceText)).toEqual(headings);
});

describe("getAllVersesExplanation localization", () => {
  beforeEach(async () => {
    await invalidateVerseExplanationLists();
    jest.clearAllMocks();
  });

  test("continues a filtered list after new content is inserted and the boundary row is deleted", async () => {
    const row = (id, verseNumber, createdOn) => ({
      ...record(), id: BigInt(id), verseNumber: BigInt(verseNumber), createdOn, updatedOn: null, createdBy: null,
    });
    const date = new Date("2026-01-01T00:00:00Z");
    const first = row(10, 1, date);
    const second = row(11, 2, date);
    const third = row(12, 3, null);
    prisma.verseExplanation.findMany
      .mockResolvedValueOnce([first, second, third])
      .mockResolvedValueOnce([first]);
    const params = { bookName: "John", pageSize: 1, listPreview: true, cursorPagination: true };
    const page1 = await getAllVersesExplanation(params);
    expect(page1.data.explanations.map(item => item.id)).toEqual([10]);

    prisma.verseExplanation.findMany
      .mockResolvedValueOnce([row(13, 4, new Date("2026-02-01T00:00:00Z")), second, third])
      .mockResolvedValueOnce([second]);
    const page2 = await getAllVersesExplanation({ ...params, page: 2, cursor: page1.data.nextCursor });
    expect(page2.data.explanations.map(item => item.id)).toEqual([11]);

    prisma.verseExplanation.findMany
      .mockResolvedValueOnce([second, third])
      .mockResolvedValueOnce([third]);
    const page3 = await getAllVersesExplanation({ ...params, page: 3, cursor: page2.data.nextCursor });
    expect(page3.data.explanations.map(item => item.id)).toEqual([12]);
    expect(page3.data.nextCursor).toBeNull();
  });

  test("shows a linked study date for an undated explanation without inventing a root timestamp", async () => {
    const studyDate = new Date("2025-12-01T10:00:00.000Z");
    prisma.verseExplanation.findMany.mockResolvedValue([
      { ...record(), id: 1n, verseNumber: 17n, createdOn: null, updatedOn: null, sharedStudy: { createdOn: studyDate } },
      { ...record(), id: 2n, verseNumber: 18n, createdOn: null, updatedOn: null },
      record(),
    ]);
    prisma.verseExplanation.count.mockResolvedValue(3);
    prisma.systemUser.findMany.mockResolvedValue([]);
    prisma.$queryRaw.mockResolvedValue([{ id: 7n }, { id: 1n, studyCreatedOn: studyDate }, { id: 2n }]);
    const { data } = await getAllVersesExplanation({ pageSize: 9, listPreview: true });
    expect(data.explanations.map(item => item.id)).toEqual([7, 1, 2]);
    expect(data.explanations[1]).toMatchObject({
      createdOn: null, updatedOn: null, studyCreatedOn: studyDate.toISOString(),
    });
    expect(data.explanations[1]).not.toHaveProperty("sharedStudy");
    expect(data.explanations[2]).not.toHaveProperty("studyCreatedOn");
    expect(prisma.verseExplanation.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.verseExplanation.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: { in: [7n, 1n, 2n] } },
    }));
  });

  test("translates the legacy fields the admin cards render and keeps canonical source", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.verseExplanation.count.mockResolvedValue(1);
    prisma.systemUser.findMany.mockResolvedValue([
      { id: "user-1", firstName: "Ada", lastName: "Lovelace", username: "ada" },
    ]);

    const result = await getAllVersesExplanation({
      page: 1,
      pageSize: 4,
      lang: "fr",
      includeSource: true,
    });

    const item = result.data.explanations[0];
    // Cards render the short snippet, so it must follow the translation.
    expect(item.explanation).toBe("fr:God gave his Son");
    // The card shows the creator's name, not their id.
    expect(item.creatorName).toBe("Ada Lovelace");
    expect(item.creatorName).not.toBe(record().createdBy);
    // The canonical snapshot still carries English for the edit screen.
    expect(item.source).toMatchObject({
      explanation: "God gave his Son",
      bookName: "John",
    });
    expect(translateMany).toHaveBeenCalledTimes(2);
  });

  test("returns only list fields instead of hydrated study internals", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.verseExplanation.count.mockResolvedValue(1);
    prisma.systemUser.findMany.mockResolvedValue([]);

    const result = await getAllVersesExplanation({ page: 1, pageSize: 4 });
    const item = result.data.explanations[0];

    expect(item).toMatchObject({
      id: 7,
      bookName: "John",
      chapter: 3,
      verseNumber: 16,
      creatorName: null,
      explanation: "God gave his Son",
    });
    for (const key of [
      "exegesis",
      "studyMetadata",
      "application",
      "wordStudies",
      "practicalApps",
      "crossReferences",
      "themes",
      "sharedStudyId",
      "createdBy",
      "updatedBy",
    ]) {
      expect(item).not.toHaveProperty(key);
    }
  });

  test("omits the source payload unless the admin opts in", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.verseExplanation.count.mockResolvedValue(1);
    prisma.systemUser.findMany.mockResolvedValue([
      { id: "user-1", firstName: "Ada", lastName: "Lovelace", username: "ada" },
    ]);

    const result = await getAllVersesExplanation({
      page: 1,
      pageSize: 4,
      lang: "fr",
    });

    expect(result.data.explanations[0].source).toBeUndefined();
    expect(result.data.explanations[0].explanation).toBe("fr:God gave his Son");
  });

  test("falls back to the updater's name when the creator is null", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([
      { ...record(), id: 8n, createdBy: null, updatedBy: "editor-2" },
    ]);
    prisma.verseExplanation.count.mockResolvedValue(1);
    prisma.systemUser.findMany.mockResolvedValue([
      { id: "editor-2", firstName: "Grace", lastName: "Hopper", username: "grace" },
    ]);

    const result = await getAllVersesExplanation({ page: 1, pageSize: 4 });

    expect(result.data.explanations[0].creatorName).toBe("Grace Hopper");
  });

  test("leaves creatorName null when no user can be resolved", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([
      { ...record(), createdBy: null, updatedBy: null },
    ]);
    prisma.verseExplanation.count.mockResolvedValue(1);
    prisma.systemUser.findMany.mockResolvedValue([]);

    const result = await getAllVersesExplanation({ page: 1, pageSize: 4 });

    expect(result.data.explanations[0].creatorName).toBeNull();
  });

  test("orders by the most recent created or updated date and paginates", async () => {
    const oldOnly = {
      ...record(), id: 1n,
      createdOn: new Date("2026-01-01T00:00:00.000Z"), updatedOn: null,
    };
    const updated = {
      ...record(), id: 2n,
      createdOn: new Date("2025-01-01T00:00:00.000Z"),
      updatedOn: new Date("2026-03-01T00:00:00.000Z"),
    };
    const recent = {
      ...record(), id: 3n,
      createdOn: new Date("2026-02-01T00:00:00.000Z"), updatedOn: null,
    };
    prisma.verseExplanation.findMany.mockResolvedValue([oldOnly, updated, recent]);
    prisma.verseExplanation.count.mockResolvedValue(3);
    prisma.systemUser.findMany.mockResolvedValue([]);

    const first = await getAllVersesExplanation({ page: 1, pageSize: 2 });
    expect(first.data.explanations.map((item) => item.id)).toEqual([2, 3]);
    expect(prisma.verseExplanation.findMany.mock.calls[0][0].select).not.toHaveProperty("exegesis");
    expect(prisma.verseExplanation.findMany.mock.calls[1][0].where).toEqual({ id: { in: [2n, 3n] } });

    const second = await getAllVersesExplanation({ page: 2, pageSize: 2 });
    expect(second.data.explanations.map((item) => item.id)).toEqual([1]);
  });

  test("filters by exact book and chapter", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.verseExplanation.count.mockResolvedValue(1);
    prisma.systemUser.findMany.mockResolvedValue([]);

    await getAllVersesExplanation({ page: 1, pageSize: 4, bookName: "John", chapter: 3 });

    expect(prisma.verseExplanation.findMany.mock.calls[0][0].where).toMatchObject({
      bookName: "John",
      chapter: 3,
    });
  });

  test("matches Berean aliases and verse ranges alongside text and creator filters", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.systemUser.findMany.mockResolvedValue([]);
    hasNkjv.mockReturnValue(true);
    const result = await getAllVersesExplanation({
      bibleVersion: "Berean", bookName: "1 Kings", chapter: "22", verseNumber: "52",
      creatorName: "Eve", search: "Ahaziah",
    }, { compactList: true });
    expect(prisma.verseExplanation.findMany.mock.calls[0][0].where).toMatchObject({
      bibleVersion: { in: ["BSB", "Berean"] }, bookName: "1 Kings", chapter: 22,
      AND: [{ OR: [{ verseNumber: 52 }, { verseNumber: { lt: 52 }, verseEnd: { gte: 52 } }] },
        { OR: [{ createdBy: { in: [] } }, { updatedBy: { in: [] } }] }],
      OR: expect.arrayContaining([{ bookName: { contains: "Ahaziah", mode: "insensitive" } }]),
    });
    expect(result.data.explanations[0]).not.toHaveProperty("nkjvPreview");
  });

  test("filters by creator/updater display name and searches names", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.verseExplanation.count.mockResolvedValue(1);
    prisma.systemUser.findMany.mockResolvedValue([
      { id: "user-1", firstName: "John", lastName: "Joe", username: "johnjoe" },
    ]);

    await getAllVersesExplanation({ page: 1, pageSize: 4, creatorName: "John" });
    expect(prisma.verseExplanation.findMany.mock.calls[0][0].where.AND).toEqual([
      {
        OR: [
          { createdBy: { in: ["user-1"] } },
          { updatedBy: { in: ["user-1"] } },
        ],
      },
    ]);

    await getAllVersesExplanation({ page: 1, pageSize: 4, search: "John" });
    expect(prisma.verseExplanation.findMany.mock.calls[2][0].where.OR).toEqual(
      expect.arrayContaining([
        { createdBy: { in: ["user-1"] } },
        { updatedBy: { in: ["user-1"] } },
      ]),
    );
  });

  test("public readers cannot request editor source, creator searches, or editor metadata", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    const result = await getAllVersesExplanation(
      { bookName: "John", listPreview: true, includeSource: true, creatorName: "Editor", search: "Son" },
      { publicList: true },
    );
    expect(result.data.explanations[0]).toMatchObject({ id: 7, bookName: "John" });
    expect(result.data.explanations[0]).not.toHaveProperty("source");
    expect(result.data.explanations[0]).not.toHaveProperty("creatorName");
    expect(result.data.explanations[0]).not.toHaveProperty("updatedOn");
    expect(prisma.systemUser.findMany).not.toHaveBeenCalled();
  });

  test("reuses identical page requests, separates language and preview settings, and invalidates stale pages", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.systemUser.findMany.mockResolvedValue([]);
    const query = { pageSize: 9, listPreview: true, bookName: "John" };
    await Promise.all([
      getAllVersesExplanation(query),
      getAllVersesExplanation({ ...query, page: "1", search: "  " }),
    ]);
    const cached = await getAllVersesExplanation(query);
    expect(cached.data.listRevision).toEqual(expect.any(String));
    expect(prisma.verseExplanation.findMany).toHaveBeenCalledTimes(2);
    await getAllVersesExplanation({ ...query, lang: "fr" });
    await getAllVersesExplanation({ ...query, listPreview: false });
    expect(prisma.verseExplanation.findMany).toHaveBeenCalledTimes(6);
    await invalidateVerseExplanationLists();
    const refreshed = await getAllVersesExplanation(query);
    expect(refreshed.data.listRevision).not.toBe(cached.data.listRevision);
    expect(prisma.verseExplanation.findMany).toHaveBeenCalledTimes(8);
  });

  test("compact admin previews omit duplicate snippets and canonical source payloads", async () => {
    prisma.verseExplanation.findMany.mockResolvedValue([record()]);
    prisma.systemUser.findMany.mockResolvedValue([]);

    const result = await getAllVersesExplanation({
      pageSize: 1,
      listPreview: true,
      includeSource: true,
    }, { compactList: true });
    const [item] = result.data.explanations;

    expect(item.preview).toMatchObject({
      explanation: expect.any(String),
      learnMore: expect.any(String),
      reference: "John 3:16",
    });
    expect(item).not.toHaveProperty("explanation");
    expect(item).not.toHaveProperty("learnMore");
    expect(item).not.toHaveProperty("source");
  });

  test("translates short shared-study previews without dropping the requested canonical source", async () => {
    const sharedText = "Shared explanation. ".repeat(30).trim();
    prisma.verseExplanation.findMany
      .mockResolvedValueOnce([record()])
      .mockResolvedValueOnce([{ ...record(), sharedStudy: {
        explanation: sharedText, introduction: "Shared introduction", takeaways: [],
      } }]);
    prisma.systemUser.findMany.mockResolvedValue([]);
    const result = await getAllVersesExplanation({ pageSize: 9, bookName: "John", listPreview: true, includeSource: true, lang: "fr" });
    const [item] = result.data.explanations;
    expect(item.explanation).toBe(item.preview.explanation);
    expect(item.explanation).toMatch(/^fr:Shared explanation/);
    expect(item.explanation.length).toBeLessThan(sharedText.length);
    expect(item.source.explanation).toBe(sharedText);
    expect(item.source).not.toHaveProperty("sharedStudy");
  });
});

test("gets canonical editor content by its primary key without requiring a passage or translating it", async () => {
  prisma.verseExplanation.findUnique.mockResolvedValue({
    ...record(),
    wordStudies: [
      { surfaceText: "Fruit trees", strongsId: null, strongsIds: ["H6086", "H6529"] },
      { surfaceText: "Biblical insight", strongsId: null },
    ],
  });
  const result = await getVerseExplanationForEdit({ id: "7", lang: "fr" });
  expect(result.status).toBe(200);
  expect(result.data).toMatchObject({ id: 7, bookName: "John", explanation: "God gave his Son" });
  expect(result.data.wordStudies).toEqual([
    { surfaceText: "Fruit trees", strongsId: "H6086/H6529", strongsIds: ["H6086", "H6529"] },
    { surfaceText: "Biblical insight", strongsId: "", strongsIds: [] },
  ]);
  expect(prisma.verseExplanation.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 7n } }));
});

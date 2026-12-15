import { translateMany } from "../../utils/translator.js";
import {
  translateDailyDevotionContent,
  translateDailyExegesisContent,
  translateDailyVerseContent,
} from "./dailyContentTranslation.js";

jest.mock("../../utils/translator.js", () => ({
  normalizeLanguage: jest.fn((lang) => typeof lang === "string" ? lang : "en"),
  translateMany: jest.fn(),
}));

describe("daily content translation", () => {
  const originalBudget = process.env.TRANSLATION_TIME_BUDGET_MS;
  const originalMaxText = process.env.TRANSLATION_MAX_TEXT_LENGTH;

  beforeEach(() => {
    translateMany.mockReset();
    translateMany.mockImplementation(async (texts) =>
      texts.map((text) => `AR:${text}`),
    );
  });

  afterEach(() => {
    if (originalBudget === undefined)
      delete process.env.TRANSLATION_TIME_BUDGET_MS;
    else process.env.TRANSLATION_TIME_BUDGET_MS = originalBudget;
    if (originalMaxText === undefined)
      delete process.env.TRANSLATION_MAX_TEXT_LENGTH;
    else process.env.TRANSLATION_MAX_TEXT_LENGTH = originalMaxText;
    jest.useRealTimers();
  });

  test("translates daily verse prose while preserving metadata", async () => {
    const item = {
      id: 12,
      title: "The Grace of Forgiveness",
      bookName: "John",
      chapter: 3,
      verseNumber: 16,
      reference: "John 3:16",
      bibleVersion: "KJV",
      text: "For God so loved the world.",
      verseText: "For God so loved the world.",
      explanation: "God's love is demonstrated.",
      reflection: "Consider God's love.",
      learnMore: "https://example.com/learn-more",
      crossReferences: JSON.stringify(["Romans 5:8"]),
      practicalApplications: JSON.stringify(["Love your neighbor"]),
      keyThemes: JSON.stringify(["Love"]),
      takeaways: JSON.stringify(["God loves the world"]),
      wordStudies: JSON.stringify([
        { word: "loved", strongs: "G25", definition: "to love" },
      ]),
    };

    const result = await translateDailyVerseContent(item, "ar");

    expect(result.text).toBe("AR:For God so loved the world.");
    expect(result.verseText).toBe("AR:For God so loved the world.");
    expect(result.title).toBe("AR:The Grace of Forgiveness");
    expect(result.sourceTitle).toBe("The Grace of Forgiveness");
    expect(result.explanation).toBe("AR:God's love is demonstrated.");
    expect(result.reflection).toBe("AR:Consider God's love.");
    expect(result.learnMore).toBe("https://example.com/learn-more");
    expect(JSON.parse(result.practicalApplications)).toEqual([
      "AR:Love your neighbor",
    ]);
    expect(JSON.parse(result.wordStudies)).toEqual([
      {
        word: "AR:loved",
        canonicalSurfaceText: "loved",
        displaySurfaceText: "AR:loved",
        strongs: "G25",
        definition: "AR:to love",
        surfaceTextGloss: "AR:loved",
        surfaceTextOriginal: "",
      },
    ]);
    expect(result.bookName).toBe("John");
    expect(result.reference).toBe("يوحنا 3:16");
    expect(result.bibleVersion).toBe("KJV");
    expect(JSON.parse(result.crossReferences)).toEqual(["رسالة روما 5:8"]);
    expect(result.contentLanguage).toBe("ar");
  });

  test("translates word-study glosses while keeping transliterations canonical", async () => {
    const item = {
      title: "The Light",
      wordStudies: JSON.stringify([
        { word: "Saw  ra’ah ", strongs: "H7200", definition: "Means to see." },
        { word: "Good   tob ", strongs: "H2895", definition: "Means good." },
        { surfaceText: "Darkness  choshek", strongs: "H2822", definition: "Refers to darkness." },
        { word: "Give Thanks — יָדָה (yadah)", strongs: "H3034", definition: "To praise." },
      ]),
    };

    const result = await translateDailyVerseContent(item, "ko");

    expect(JSON.parse(result.wordStudies)).toEqual([
      {
        word: "AR:Saw — ra’ah",
        canonicalSurfaceText: "Saw  ra’ah ",
        displaySurfaceText: "AR:Saw — ra’ah",
        strongs: "H7200",
        definition: "AR:Means to see.",
        surfaceTextGloss: "AR:Saw",
        surfaceTextOriginal: "ra’ah",
      },
      {
        word: "AR:Good — tob",
        canonicalSurfaceText: "Good   tob ",
        displaySurfaceText: "AR:Good — tob",
        strongs: "H2895",
        definition: "AR:Means good.",
        surfaceTextGloss: "AR:Good",
        surfaceTextOriginal: "tob",
      },
      {
        surfaceText: "AR:Darkness — choshek",
        canonicalSurfaceText: "Darkness  choshek",
        displaySurfaceText: "AR:Darkness — choshek",
        strongs: "H2822",
        definition: "AR:Refers to darkness.",
        surfaceTextGloss: "AR:Darkness",
        surfaceTextOriginal: "choshek",
      },
      {
        word: "AR:Give Thanks — יָדָה (yadah)",
        canonicalSurfaceText: "Give Thanks — יָדָה (yadah)",
        displaySurfaceText: "AR:Give Thanks — יָדָה (yadah)",
        strongs: "H3034",
        definition: "AR:To praise.",
        surfaceTextGloss: "AR:Give Thanks",
        surfaceTextOriginal: "יָדָה (yadah)",
      },
    ]);
  });

  test("does not mark an unchanged English title as translated", async () => {
    translateMany.mockImplementation(async texts => texts.map(text =>
      text === "The Grace of Forgiveness" ? text : `FR:${text}`));
    const item = { title: "The Grace of Forgiveness", content: "Reflect on forgiveness." };
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(translateDailyDevotionContent(item, "fr")).resolves.toEqual({ ...item, contentLanguage: "en" });
      await expect(translateDailyDevotionContent(item, "fr", { throwOnFailure: true })).rejects.toThrow("title was not translated");
    } finally {
      warning.mockRestore();
    }
  });

  test("translates devotion title, content, and rich prose", async () => {
    const result = await translateDailyDevotionContent(
      {
        title: "Walk in faith",
        content: "Trust God today.",
        finalThoughts: "Remain faithful.",
        displayDate: "2026-08-24T00:00:00.000Z",
      },
      "ar",
    );

    expect(result.title).toBe("AR:Walk in faith");
    expect(result.content).toBe("AR:Trust God today.");
    expect(result.finalThoughts).toBe("AR:Remain faithful.");
    expect(result.displayDate).toBe("2026-08-24T00:00:00.000Z");
    expect(result.contentLanguage).toBe("ar");
  });

  test("translates exegesis prose but preserves references and tags", async () => {
    const result = await translateDailyExegesisContent(
      {
        title: "The Word",
        passageReference: "John 1:1-5",
        teachingBody: "The Word was with God.",
        application: "Listen to the Word.",
        tags: "john,word",
      },
      "ar",
    );

    expect(result.title).toBe("AR:The Word");
    expect(result.teachingBody).toBe("AR:The Word was with God.");
    expect(result.application).toBe("AR:Listen to the Word.");
    expect(result.passageReference).toBe("John 1:1-5");
    expect(result.reference).toBe("يوحنا 1:1-5");
    expect(result.tags).toBe("john,word");
  });

  test("localizes the reference and cross-reference explanation", async () => {
    const result = await translateDailyDevotionContent(
      {
        bookName: "Jeremiah",
        chapter: 29,
        verseNumber: 11,
        bibleVersion: "NKJV",
        content:
          "Jeremiah 29:11 (NKJV)\nFor I know the plans I have for you.\n\nA future with hope.",
        crossReferences: JSON.stringify([
          "Proverbs 3:5–6 — Trust in the Lord",
          "Romans 8:28",
          "Rom 8:28—God loves us",
        ]),
      },
      "zh",
    );

    expect(result.bookName).toBe("Jeremiah");
    expect(result.reference).toBe("耶利米书 29:11");
    expect(result.content.split("\n")[0]).toBe("耶利米书 29:11 (NKJV)");
    expect(JSON.parse(result.crossReferences)).toEqual([
      "箴言 3:5–6 — AR:Trust in the Lord",
      "罗马书 8:28",
      "罗马书 8:28—AR:God loves us",
    ]);
    expect(result.contentLanguage).toBe("zh");
  });

  test("keeps malformed JSON and English responses unchanged", async () => {
    const item = { text: "Verse", keyThemes: "not-json" };

    await expect(translateDailyVerseContent(item, "en")).resolves.toBe(item);
    expect(translateMany).not.toHaveBeenCalled();

    const translated = await translateDailyVerseContent(item, "ar");
    expect(translated.keyThemes).toBe("not-json");
  });

  test("returns the original record when translation is unavailable", async () => {
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    translateMany.mockRejectedValueOnce(new Error("offline"));
    const item = { title: "Original", content: "Original content" };

    await expect(translateDailyDevotionContent(item, "ar")).resolves.toEqual({ ...item, contentLanguage: "en" });
    warning.mockRestore();
  });

  test("surfaces provider failures when strict translation is requested", async () => {
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    translateMany.mockRejectedValueOnce(new Error("offline"));

    await expect(
      translateDailyDevotionContent(
        { title: "Original", content: "Original content" },
        "pt",
        { throwOnFailure: true },
      ),
    ).rejects.toThrow("offline");
    expect(translateMany).toHaveBeenCalledWith(
      ["Original", "Original content"],
      "pt",
      { throwOnFailure: true, retryUnchanged: true, qualityRetry: true },
    );
    warning.mockRestore();
  });

  test("fully translates large records across multiple bounded batches", async () => {
    process.env.TRANSLATION_MAX_TEXT_LENGTH = "20";
    process.env.TRANSLATION_TIME_BUDGET_MS = "1000";
    const item = {
      title: "A sufficiently long title",
      content: "A devotional body that is also longer than one small batch",
      reflection: "A final reflection that must not remain English",
    };

    const result = await translateDailyDevotionContent(item, "fr");

    expect(result).toEqual({
      title: `AR:${item.title}`,
      sourceTitle: item.title,
      content: `AR:${item.content}`,
      reflection: `AR:${item.reflection}`,
      contentLanguage: "fr",
    });
    expect(translateMany).toHaveBeenCalledTimes(3);
  });

  test("falls back to the original record when translation exceeds the time budget", async () => {
    jest.useFakeTimers();
    process.env.TRANSLATION_TIME_BUDGET_MS = "50";
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    // Simulate a slow / hanging translation provider by never resolving.
    translateMany.mockImplementation(
      () => new Promise(() => {}),
    );
    const item = { title: "Slow title", content: "Slow content" };

    const promise = translateDailyDevotionContent(item, "ar");
    jest.advanceTimersByTime(51);
    await expect(promise).resolves.toEqual({ ...item, contentLanguage: "en" });
    expect(translateMany).toHaveBeenCalled();
    warning.mockRestore();
  });

  test("allows background translation to finish without the presentation budget", async () => {
    jest.useFakeTimers();
    process.env.TRANSLATION_TIME_BUDGET_MS = "50";
    let resolveTranslation;
    translateMany.mockImplementationOnce(
      (texts) =>
        new Promise((resolve) => {
          resolveTranslation = () =>
            resolve(texts.map((text) => `HI:${text}`));
        }),
    );
    const item = { title: "Patient title", content: "Patient content" };

    const promise = translateDailyDevotionContent(item, "hi", {
      throwOnFailure: true,
      timeBudgetMs: 0,
    });
    jest.advanceTimersByTime(51);
    resolveTranslation();

    await expect(promise).resolves.toEqual({
      title: "HI:Patient title",
      sourceTitle: "Patient title",
      content: "HI:Patient content",
      contentLanguage: "hi",
    });
  });
});

import { cache } from "../services/cacheService.js";
import {
  translateBatch as translateBatchWithLibre,
  translateText as translateWithLibre,
} from "../modules/text-to-text-translation/service.js";
import {
  canUseGoogleFree,
  translateGoogleFree,
} from "../services/googleFreeTranslation.js";
import {
  normalizeLanguage,
  translateLongText,
  translateMany,
  translateResult,
  translateText,
} from "./translator.js";

jest.mock("../services/cacheService.js", () => ({
  cache: {
    get: jest.fn(),
    set: jest.fn(),
  },
}));

jest.mock("../services/googleFreeTranslation.js", () => ({
  canUseGoogleFree: jest.fn(() => true),
  translateGoogleFree: jest.fn(),
}));

jest.mock("../modules/text-to-text-translation/service.js", () => ({
  translateBatch: jest.fn(),
  translateText: jest.fn(),
}));

describe("LibreTranslate compatibility adapter", () => {
  beforeEach(() => {
    cache.get.mockReset().mockResolvedValue(null);
    cache.set.mockReset().mockResolvedValue(undefined);
    canUseGoogleFree.mockReset().mockReturnValue(true);
    translateGoogleFree.mockReset().mockImplementation(async (texts, { target }) =>
      texts.map((text) => `google-${target}:${text}`));
    translateWithLibre.mockReset().mockImplementation(async ({ q, target }) => ({
      translatedText: `${target}:${q}`,
    }));
    translateBatchWithLibre.mockReset().mockImplementation(async ({ q, target }) => ({
      translations: q.map((text) => ({ translatedText: `${target}:${text}` })),
    }));
  });

  test("preserves the legacy string return contract", async () => {
    await expect(translateText("Unique hello", "ar")).resolves.toBe(
      "ar:Unique hello",
    );
    expect(translateWithLibre).toHaveBeenCalledWith({
      q: "Unique hello",
      source: "en",
      target: "ar",
    });
  });

  test("normalizes invalid language input to English", async () => {
    expect(normalizeLanguage(123)).toBe("en");
    expect(normalizeLanguage("../../es")).toBe("en");
    expect(normalizeLanguage("zh-Hans")).toBe("zh-Hans");
    await expect(translateText("Do not translate", 123)).resolves.toBe(
      "Do not translate",
    );
  });

  test("bypasses English and preserves empty batch positions", async () => {
    await expect(translateText("English text", "en")).resolves.toBe(
      "English text",
    );
    await expect(translateMany(["First unique", "", "Third unique"], "ar"))
      .resolves.toEqual(["ar:First unique", "", "ar:Third unique"]);
    expect(translateBatchWithLibre).toHaveBeenCalledTimes(1);
    expect(translateWithLibre).not.toHaveBeenCalled();
  });

  test("translates ten short fields in one provider request", async () => {
    const fields = Array.from(
      { length: 10 },
      (_, index) => `Unique prologue field ${index}`,
    );

    await expect(translateMany(fields, "fr")).resolves.toEqual(
      fields.map((text) => `fr:${text}`),
    );
    expect(translateBatchWithLibre).toHaveBeenCalledTimes(1);
    expect(translateBatchWithLibre).toHaveBeenCalledWith({
      q: fields,
      source: "en",
      target: "fr",
      format: "text",
    });
  });

  test("translates a multi-field set in one provider request", async () => {
    const fields = Array.from(
      { length: 90 },
      (_, index) => `Unique text field ${index}`,
    );

    await expect(translateMany(fields, "ar")).resolves.toEqual(
      fields.map((text) => `ar:${text}`),
    );
    expect(translateBatchWithLibre).toHaveBeenCalledTimes(1);
    expect(translateBatchWithLibre.mock.calls[0][0].q).toHaveLength(90);
  });

  test("repairs corrupted Odia vowel signs without stripping product names or placeholders", async () => {
    const text = "ଦ Daily ନିକ ପ reading ଼ିବା — Exegesis {count}";
    expect(await translateMany([text], "or")).toEqual(["or:ଦୈନିକ ପଢ଼ିବା — Exegesis {count}"]);
  });

  test("retries long English echoes when retryUnchanged is enabled", async () => {
    const sentence = "Unique sentence that the provider echoes back unchanged.";
    translateBatchWithLibre.mockImplementationOnce(async ({ q }) => ({
      translations: q.map((text) => ({ translatedText: text })),
    }));

    await expect(
      translateMany([sentence], "ar", { retryUnchanged: true }),
    ).resolves.toEqual([`ar:${sentence}`]);
    expect(translateWithLibre).toHaveBeenCalledWith(
      expect.objectContaining({ q: sentence, target: "ar", requireChanged: true }),
    );
  });

  test("returns original text when LibreTranslate is unavailable", async () => {
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    translateWithLibre.mockRejectedValueOnce(new Error("offline"));

    await expect(translateText("Unique fallback", "ar")).resolves.toBe(
      "Unique fallback",
    );
    warning.mockRestore();
  });

  test("returns original batch fields when LibreTranslate is unavailable", async () => {
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    translateBatchWithLibre.mockRejectedValueOnce(new Error("offline"));

    await expect(
      translateMany(["Unique purpose", "Unique summary"], "sw"),
    ).resolves.toEqual(["Unique purpose", "Unique summary"]);
    warning.mockRestore();
  });

  test("keeps strict and fail-soft behavior separate for shared batch work", async () => {
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    let rejectProvider;
    let markStarted;
    const started = new Promise((resolve) => {
      markStarted = resolve;
    });
    translateBatchWithLibre.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectProvider = reject;
          markStarted();
        }),
    );
    const texts = ["Shared purpose", "Shared summary"];

    const failSoft = translateMany(texts, "pt");
    await started;
    const strict = translateMany(texts, "pt", { throwOnFailure: true });
    rejectProvider(new Error("offline"));

    await expect(failSoft).resolves.toEqual(texts);
    await expect(strict).rejects.toThrow("offline");
    warning.mockRestore();
  });

  test("splits text over the configured service limit", async () => {
    const previousLimit = process.env.TRANSLATION_MAX_TEXT_LENGTH;
    process.env.TRANSLATION_MAX_TEXT_LENGTH = "20";

    const result = await translateLongText(
      "First sentence. Second sentence. Third sentence.",
      "ar",
    );

    expect(result).toContain("ar:First sentence.");
    expect(translateWithLibre.mock.calls.length).toBeGreaterThan(1);
    if (previousLimit === undefined) {
      delete process.env.TRANSLATION_MAX_TEXT_LENGTH;
    } else {
      process.env.TRANSLATION_MAX_TEXT_LENGTH = previousLimit;
    }
  });

  test("prefers the contextual provider for isolated glosses", async () => {
    await expect(
      translateMany(["Good", "Light"], "ko", { preferGoogle: true }),
    ).resolves.toEqual(["google-ko:Good", "google-ko:Light"]);
    expect(translateGoogleFree).toHaveBeenCalledWith(
      ["Good", "Light"],
      { source: "en", target: "ko", requireChanged: false },
    );
    expect(translateBatchWithLibre).not.toHaveBeenCalled();
  });

  test("retries prose that keeps English words inside a translated sentence", async () => {
    translateBatchWithLibre.mockResolvedValueOnce({
      translations: [
        { translatedText: "성경을 통해, ignorance 또는 영적 실명을 나타냅니다." },
        { translatedText: "온전히 번역된 문장입니다." },
      ],
    });
    translateGoogleFree.mockResolvedValueOnce([
      "성경을 통해 무지 또는 영적 실명을 나타냅니다.",
    ]);

    await expect(
      translateMany(["Scripture, ignorance.", "A translated sentence."], "ko", {
        qualityRetry: true,
      }),
    ).resolves.toEqual([
      "성경을 통해 무지 또는 영적 실명을 나타냅니다.",
      "온전히 번역된 문장입니다.",
    ]);
    expect(translateGoogleFree).toHaveBeenCalledWith(
      ["Scripture, ignorance."],
      { source: "en", target: "ko", requireChanged: true },
    );
  });

  test("falls back to the regular provider when contextual translation fails", async () => {
    translateGoogleFree.mockRejectedValueOnce(new Error("rate limited"));
    await expect(
      translateMany(["Benevolent"], "ko", { preferGoogle: true }),
    ).resolves.toEqual(["ko:Benevolent"]);
    expect(translateBatchWithLibre).toHaveBeenCalledTimes(1);
  });

  test("translates only a service result message", async () => {
    const result = { status: 200, message: "Unique success", data: { id: 1 } };
    await expect(translateResult(result, "ar")).resolves.toEqual({
      ...result,
      message: "ar:Unique success",
    });
  });
});

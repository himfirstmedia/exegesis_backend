import {
  normalizeLanguage,
  translateMany,
} from "../../utils/translator.js";
import {
  buildLocalizedReference,
  localizeReferenceText,
  splitCrossReference,
} from "./bookNames.js";
import { localizeBookNames } from "../../utils/localizedBookNames.js";
import { withWordStudyGloss, WORD_STUDY_GLOSS_OPTIONS } from "../strongs/surfaceText.js";

const VERSE_FIELDS = [
  "title",
  "text",
  "verseText",
  "reflection",
  "explanation",
  "learnMore",
  "application",
  "verseIntroduction",
  "backgroundAuthor",
  "backgroundBook",
  "backgroundContext",
  "finalThoughts",
];

const DEVOTION_FIELDS = ["title", "content", ...VERSE_FIELDS.filter(field => field !== "title"), "prayer"];
const EXEGESIS_FIELDS = [
  "title",
  "introduction",
  "contextSummary",
  "teachingBody",
  "application",
  "prayer",
];

const ARRAY_FIELDS = ["practicalApplications", "keyThemes", "takeaways", "reflectionQuestions", "learningPoints"];
const translationWarnings = new Map();

const getMaxBatchCharacters = () => {
  const value = Number.parseInt(process.env.TRANSLATION_MAX_TEXT_LENGTH, 10);
  return Number.isInteger(value) && value > 0 ? value : 20000;
};

const getMaxBatchItems = () => {
  const value = Number.parseInt(process.env.TRANSLATION_MAX_BATCH_ITEMS, 10);
  return Number.isInteger(value) && value > 0 ? value : 100;
};

// Return cached/source content before the app's 12-second request timeout. Any
// provider work still resolves independently and can populate lower-level
// translation caches for the next request.
const getTranslationTimeBudget = () => {
  const value = Number.parseInt(process.env.TRANSLATION_TIME_BUDGET_MS, 10);
  return Number.isInteger(value) && value > 0 ? value : 9000;
};

const addText = (entries, value, setValue, options = {}) => {
  if (
    typeof value === "string" &&
    value.trim() &&
    !/^https?:\/\/\S+$/i.test(value.trim())
  ) {
    entries.push({ value, setValue, ...options });
  }
};

const addJsonArray = (record, field, entries) => {
  if (typeof record[field] !== "string") return;
  try {
    const values = JSON.parse(record[field]);
    if (!Array.isArray(values)) return;
    const translated = [...values];
    values.forEach((value, index) => {
      addText(entries, value, (next) => {
        translated[index] = next;
        record[field] = JSON.stringify(translated);
      });
    });
  } catch {
    // Keep malformed legacy JSON unchanged.
  }
};

/**
 * Cross-reference entries are usually "Book chapter:verse — explanation".
 * Translate only the explanation: machine providers either leave the English
 * book name untouched or replace it with an unrelated word (for example
 * Chinese LibreTranslate renders "Proverbs" as "原词"). The localized book
 * name comes from the static map instead.
 */
const addCrossReferences = (record, entries, lang) => {
  if (typeof record.crossReferences !== "string") return;
  try {
    const values = JSON.parse(record.crossReferences);
    if (!Array.isArray(values)) return;
    const translated = [...values];
    values.forEach((value, index) => {
      if (typeof value !== "string" || !value.trim()) return;
      const parts = splitCrossReference(value);
      if (parts && parts.text) {
        const reference = localizeReferenceText(parts.reference, lang);
        addText(entries, parts.text, (next) => {
          translated[index] = `${reference}${parts.separator}${next}`;
          record.crossReferences = JSON.stringify(translated);
        });
        return;
      }
      translated[index] = localizeReferenceText(value, lang);
      record.crossReferences = JSON.stringify(translated);
    });
  } catch {
    // Keep malformed legacy JSON unchanged.
  }
};

/**
 * Devotion `content` stores the reference on its first line followed by the
 * verse text and meditation. Replace that line after translation so the
 * embedded reference is localized even when the provider leaves it English.
 */
const localizeContentReference = (record, lang) => {
  if (typeof record.content !== "string" || !record.bookName) return;
  const lines = record.content.split("\n");
  if (!lines.length) return;
  const reference = buildLocalizedReference(record, lang);
  if (!reference) return;
  const version = record.bibleVersion ? ` (${record.bibleVersion})` : "";
  lines[0] = `${reference}${version}`;
  record.content = lines.join("\n");
};

const addWordStudies = (record, entries) => {
  const storedAsJson = typeof record.wordStudies === "string";
  try {
    const values = storedAsJson ? JSON.parse(record.wordStudies) : record.wordStudies;
    if (!Array.isArray(values)) return;
    const translated = values.map(value => value && typeof value === "object" && !Array.isArray(value)
      ? withWordStudyGloss({ ...value }) : value);
    const write = () => {
      record.wordStudies = storedAsJson ? JSON.stringify(translated) : translated;
    };
    translated.forEach((value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const { surfaceTextGloss: gloss, surfaceTextOriginal: original } = value;
      if (gloss) {
        addText(entries, gloss, (next) => {
          const applied = original ? `${next} — ${original}` : next;
          if (typeof value.word === "string") value.word = applied;
          if (typeof value.surfaceText === "string") value.surfaceText = applied;
          value.surfaceTextGloss = next;
          write();
        }, { gloss: true });
      }
      ["definition", "customDefinition", "contextualMeaning"].forEach(field => {
        addText(entries, value[field], (next) => {
          value[field] = next;
          write();
        });
      });
    });
  } catch {
    // Keep malformed legacy JSON unchanged.
  }
};

const withTimeout = (promise, ms) => {
  if (!ms || ms <= 0) return promise;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`Translation exceeded ${ms}ms budget`)),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const translateEntries = async (entries, lang, timeBudgetMs) => {
  const maxCharacters = getMaxBatchCharacters();
  const maxItems = getMaxBatchItems();
  const budgetMs = timeBudgetMs ?? getTranslationTimeBudget();
  const startedAt = Date.now();

  const translateGroup = async (group, options) => {
    let batch = [];
    let characterCount = 0;

    const flush = async () => {
      if (!batch.length) return;
      // Keep the budget honest across multiple flushes: remaining budget goes
      // down as time elapses, so a long devotion cannot exceed the cap in total.
      const remaining =
        budgetMs > 0 ? Math.max(budgetMs - (Date.now() - startedAt), 1) : 0;
      const result = await withTimeout(
        translateMany(
          batch.map((entry) => entry.value),
          lang,
          { throwOnFailure: true, retryUnchanged: true, ...options },
        ),
        remaining,
      );
      result.forEach((translation, index) => {
        // Translated prose can still contain English book names — including
        // references in the middle of a sentence or a name carrying a target
        // language particle ("Genesis의"). Normalize every prose value before
        // it is written back, not just the standalone reference fields.
        batch[index].setValue(
          batch[index].gloss ? translation : localizeBookNames(translation, lang),
        );
      });
      batch = [];
      characterCount = 0;
    };

    for (const entry of group) {
      if (
        batch.length >= maxItems ||
        (batch.length && characterCount + entry.value.length > maxCharacters)
      ) {
        await flush();
      }
      batch.push(entry);
      characterCount += entry.value.length;
    }
    await flush();
  };

  const glossEntries = entries.filter((entry) => entry.gloss);
  const proseEntries = entries.filter((entry) => !entry.gloss);
  if (glossEntries.length) {
    await translateGroup(glossEntries, WORD_STUDY_GLOSS_OPTIONS);
  }
  await translateGroup(proseEntries, { qualityRetry: true });
};

const translateRecord = async (
  item,
  lang,
  fields,
  includeRichFields,
  { throwOnFailure = false, timeBudgetMs } = {},
) => {
  const target = normalizeLanguage(lang);
  if (!item || target.toLowerCase() === "en") return item;

  const translated = { ...item };
  const entries = [];
  fields.forEach((field) => {
    addText(entries, translated[field], (value) => {
      translated[field] = value;
    });
  });

  if (includeRichFields) {
    ARRAY_FIELDS.forEach((field) => addJsonArray(translated, field, entries));
    addCrossReferences(translated, entries, target);
    addWordStudies(translated, entries);
  }

  const finalize = () => {
    const reference = buildLocalizedReference(translated, target);
    if (reference) translated.reference = reference;
    if (includeRichFields) localizeContentReference(translated, target);
    return {
      ...translated,
      ...(typeof item.title === "string" ? { sourceTitle: item.title } : {}),
      contentLanguage: target,
    };
  };

  if (!entries.length) return finalize();

  try {
    await translateEntries(entries, target, timeBudgetMs);
    if (typeof item.title === "string" && item.title.trim() &&
        translated.title?.trim() === item.title.trim()) {
      throw new Error("Daily content title was not translated");
    }
    return finalize();
  } catch (error) {
    const warningKey = `${target}:${error.message}`;
    const lastWarning = translationWarnings.get(warningKey) || 0;
    if (Date.now() - lastWarning >= 30000) {
      translationWarnings.set(warningKey, Date.now());
      console.warn(
        `[daily-content] Translation to ${target} failed; serving English content:`,
        error.message,
      );
    }
    if (throwOnFailure) throw error;
    // Mark the payload as English explicitly: the caller (and the app) uses
    // this to know the text still has to be translated. The reference is still
    // safe to localize from the canonical book/chapter/verse fields.
    const reference = buildLocalizedReference(item, target);
    return {
      ...item,
      ...(reference ? { reference } : {}),
      contentLanguage: "en",
    };
  }
};

export const translateDailyVerseContent = (item, lang, options) =>
  translateRecord(item, lang, VERSE_FIELDS, true, options);

export const translateDailyDevotionContent = (item, lang, options) =>
  translateRecord(item, lang, DEVOTION_FIELDS, true, options);

export const translateDailyExegesisContent = (item, lang, options) =>
  translateRecord(item, lang, EXEGESIS_FIELDS, false, options);

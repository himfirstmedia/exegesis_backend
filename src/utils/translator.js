import { cache } from "../services/cacheService.js";
import { repairOdia } from "./odiaTranslation.js";
import { splitText } from "../modules/text-to-text-translation/helper.js";
import {
  translateBatch as translateBatchWithLibre,
  translateText as translateWithLibre,
} from "../modules/text-to-text-translation/service.js";
import {
  canUseGoogleFree,
  translateGoogleFree,
} from "../services/googleFreeTranslation.js";

const CACHE_TTL = 7 * 24 * 60 * 60;
const CACHE_MAX = 500;
const BATCH_SIZE = 100;
const memoryCache = new Map();
const inFlight = new Map();
const warningTimes = new Map();

export const normalizeLanguage = (lang, fallback = "en") => {
  if (typeof lang !== "string") return fallback;
  const normalized = lang.trim();
  return /^[a-z]{2,3}(?:-[A-Za-z]{2,4})?$/.test(normalized)
    ? normalized
    : fallback;
};

const hashText = (text) => {
  let hash = 0;
  for (let index = 0; index < text.length; index += 1) {
    hash = (hash << 5) - hash + text.charCodeAt(index);
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
};

const getMaxTextLength = () => {
  const value = Number.parseInt(process.env.TRANSLATION_MAX_TEXT_LENGTH, 10);
  return Number.isInteger(value) && value > 0 ? value : 20000;
};

const getCacheKey = (text, lang, mode = "", source = "en") => {
  const model = process.env.LIBRETRANSLATE_MODEL_VERSION || "1.9.6";
  // v7 drops translations cached before gloss/quality retries. Glosses use a
  // separate namespace because the same source word can be translated in
  // isolation (`Saw` → `봤다`) instead of as part of a sentence.
  const version = source === "auto" ? "v8" : "v7";
  return `${mode ? `${mode}:` : ""}${version}:libretranslate:${model}:${source}:${lang}:${hashText(text)}`;
};

// Single-word word-study glosses need a contextual provider. LibreTranslate
// renders `Good` as `제품 정보` and `Light` as `제품 정보` when given no sentence,
// while Google's free endpoint returns the lexical meaning. Batch/definition
// text still uses the regular provider chain.
const TARGETS_WITH_NON_LATIN_SCRIPT = new Set([
  "am", "ar", "as", "bn", "doi", "el", "fa", "gu", "he", "hi", "ja", "kn",
  "ko", "kok", "mai", "ml", "mni", "mr", "ne", "or", "pa", "ru", "sa", "sat",
  "sd", "ta", "te", "th", "uk", "ur", "zh",
]);
const LATIN_WORD = /[A-Za-z]{3,}/g;
const latinWordCount = (value) =>
  (String(value || "").replace(/ZXQ\s*PH\s*\d+\s*QXZ/gi, "").match(LATIN_WORD) || []).length;

const needsLatinQualityRetry = (target, source, translated) =>
  TARGETS_WITH_NON_LATIN_SCRIPT.has(normalizeLanguage(target)) &&
  typeof translated === "string" &&
  translated.trim() &&
  latinWordCount(translated) > 0 &&
  latinWordCount(translated) <= Math.max(6, latinWordCount(source));

const translateWithGoogle = async (texts, lang, options = {}) => {
  if (!canUseGoogleFree({ format: "text" })) {
    throw new Error("Google translation is unavailable");
  }
  const values = await translateGoogleFree(texts, {
    source: options.source || "en",
    target: lang,
    requireChanged: !!options.requireChanged,
  });
  if (
    !Array.isArray(values) ||
    values.length !== texts.length ||
    values.some((value) => typeof value !== "string" || !value.trim())
  ) {
    throw new Error("Google translation returned incomplete text");
  }
  return values;
};

const setMemoryCache = (key, value) => {
  if (memoryCache.size >= CACHE_MAX) {
    memoryCache.delete(memoryCache.keys().next().value);
  }
  memoryCache.set(key, value);
};

const warnProviderFailure = (lang, message) => {
  const now = Date.now();
  if (now - (warningTimes.get(lang) || 0) < 30000) return;
  warningTimes.set(lang, now);
  console.warn(`[translator] Translation providers failed for ${lang}:`, message);
};

/**
 * A provider can report success while echoing a whole sentence back in the
 * source language. Short labels and proper nouns legitimately survive, but a
 * multi-word sentence should be retried through the fallback chain instead of
 * being cached as a valid translation.
 */
const isLikelyUntranslated = (source, translated) =>
  typeof source === "string" &&
  typeof translated === "string" &&
  source.trim() === translated.trim() &&
  source.length >= 24 &&
  source.trim().split(/\s+/).length >= 4;

const isUnchanged = (source, translated) => source.trim() === translated?.trim();
const translationMode = ({ preferGoogle, requireChanged, qualityRetry }) =>
  preferGoogle ? (requireChanged ? "gloss-v2" : "gloss") :
    requireChanged ? "strict" : qualityRetry ? "quality" : "";

const resolveProviderPromise = async (
  promise,
  sourceText,
  lang,
  throwOnFailure,
) => {
  try {
    return await promise;
  } catch (error) {
    warnProviderFailure(lang, error.message);
    if (throwOnFailure) throw error;
    return sourceText;
  }
};

const translateChunk = async (
  text,
  lang,
  {
    throwOnFailure = false,
    requireChanged = false,
    preferGoogle = false,
    qualityRetry = false,
    source = "en",
  } = {},
) => {
  const mode = translationMode({ preferGoogle, requireChanged, qualityRetry });
  const cacheKey = getCacheKey(text, lang, mode, source);
  if (memoryCache.has(cacheKey)) return memoryCache.get(cacheKey);
  if (inFlight.has(cacheKey)) {
    return resolveProviderPromise(
      inFlight.get(cacheKey),
      text,
      lang,
      throwOnFailure,
    );
  }

  const promise = (async () => {
    const cached = await cache.get("translations", cacheKey);
    if (typeof cached === "string") {
      setMemoryCache(cacheKey, cached);
      return cached;
    }

    let translated;
    if (preferGoogle) {
      try {
        [translated] = await translateWithGoogle([text], lang, {
          requireChanged,
          source,
        });
      } catch {
        // The regular provider chain below remains the offline/rate-limit path.
      }
    }
    if (!translated) {
      const result = await translateWithLibre({
        q: text,
        source,
        target: lang,
        ...(requireChanged ? { requireChanged: true } : {}),
      });
      translated = result.translatedText || text;
      if (qualityRetry && needsLatinQualityRetry(lang, text, translated)) {
        try {
          const [retried] = await translateWithGoogle([text], lang, {
            requireChanged: true,
            source,
          });
          if (latinWordCount(retried) < latinWordCount(translated)) {
            translated = retried;
          }
        } catch {
          // Keep the provider's output when the quality retry is unavailable.
        }
      }
    }
    if (requireChanged && isUnchanged(text, translated)) {
      throw new Error("Translation provider returned unchanged text");
    }
    setMemoryCache(cacheKey, translated);
    void cache.set("translations", cacheKey, translated, CACHE_TTL);
    return translated;
  })().finally(() => inFlight.delete(cacheKey));

  inFlight.set(cacheKey, promise);
  return resolveProviderPromise(promise, text, lang, throwOnFailure);
};

export const translateText = async (text, lang = "en", options = {}) => {
  const target = normalizeLanguage(lang);
  if (!text || target.toLowerCase() === (options.source || "en")) return text;
  const result = text.length > getMaxTextLength()
    ? await translateLongText(text, target, options) : await translateChunk(text, target, options);
  return target === 'or' ? repairOdia(result) : result;
};

export const translateMany = async (texts = [], lang = "en", options = {}) => {
  const target = normalizeLanguage(lang);
  const source = options.source || "en";
  if (target.toLowerCase() === source) return texts;

  const results = [];
  for (let index = 0; index < texts.length; index += BATCH_SIZE) {
    const batch = texts.slice(index, index + BATCH_SIZE);
    const batchCharacters = batch.reduce(
      (total, text) => total + (typeof text === "string" ? text.length : 0),
      0,
    );
    if (
      batchCharacters > getMaxTextLength() ||
      batch.some((text) => typeof text === "string" && text.length > getMaxTextLength())
    ) {
      results.push(
        ...(await Promise.all(
          batch.map((text) => translateText(text, target, options)),
        )),
      );
      continue;
    }

    const translated = new Array(batch.length);
    const missing = [];
    const mode = translationMode(options);
    await Promise.all(
      batch.map(async (text, batchIndex) => {
        if (!text) {
          translated[batchIndex] = text;
          return;
        }
        const cacheKey = getCacheKey(text, target, mode, source);
        if (memoryCache.has(cacheKey)) {
          translated[batchIndex] = memoryCache.get(cacheKey);
          return;
        }
        if (inFlight.has(cacheKey)) {
          translated[batchIndex] = await resolveProviderPromise(
            inFlight.get(cacheKey),
            text,
            target,
            options.throwOnFailure,
          );
          return;
        }
        const cached = await cache.get("translations", cacheKey);
        if (typeof cached === "string") {
          setMemoryCache(cacheKey, cached);
          translated[batchIndex] = cached;
          return;
        }
        missing.push({ text, batchIndex, cacheKey });
      }),
    );

    if (missing.length > 0) {
      let values = null;
      let success = true;

      if (options.preferGoogle) {
        try {
          values = await translateWithGoogle(
            missing.map((item) => item.text),
            target,
            { requireChanged: options.requireChanged, source },
          );
        } catch {
          // Fall through to the regular provider chain.
          values = null;
        }
      }

      if (!values) {
        const providerPromise = translateBatchWithLibre({
          q: missing.map((item) => item.text),
          source,
          target,
          format: "text",
        }).then((response) =>
          response.translations.map(
            (item, itemIndex) =>
              item.translatedText || missing[itemIndex].text,
          ),
        );

        const itemPromises = missing.map((item, itemIndex) => {
          const itemPromise = providerPromise
            .then((values) => values[itemIndex])
            .finally(() => inFlight.delete(item.cacheKey));
          inFlight.set(item.cacheKey, itemPromise);
          return itemPromise;
        });

        try {
          values = await Promise.all(itemPromises);
        } catch (error) {
          warnProviderFailure(target, error.message);
          if (options.throwOnFailure) throw error;
          success = false;
          values = missing.map((item) => item.text);
        }
      }

      if (success && options.qualityRetry) {
        const retryItems = missing
          .map((item, index) => ({ item, index }))
          .filter(({ item, index }) =>
            needsLatinQualityRetry(target, item.text, values[index]),
          );
        if (retryItems.length) {
          try {
            const retried = await translateWithGoogle(
              retryItems.map(({ item }) => item.text),
              target,
              { requireChanged: true, source },
            );
            retryItems.forEach(({ index }, retryIndex) => {
              if (
                latinWordCount(retried[retryIndex]) <
                latinWordCount(values[index])
              ) {
                values[index] = retried[retryIndex];
              }
            });
          } catch {
            // Keep provider output when the quality retry is unavailable.
          }
        }
      }

      missing.forEach((item, itemIndex) => {
        const value = values[itemIndex];
        translated[item.batchIndex] = value;
        if (success) {
          // Do not persist an English sentence as a successful translation;
          // that would make the gap permanent for the cache TTL.
          if (!isLikelyUntranslated(item.text, value) &&
              !(options.requireChanged && isUnchanged(item.text, value))) {
            setMemoryCache(item.cacheKey, value);
            void cache.set("translations", item.cacheKey, value, CACHE_TTL);
          }
        }
      });

      if (success && (options.retryUnchanged || options.requireChanged)) {
        const unchanged = missing.filter((item, itemIndex) =>
          options.requireChanged ? isUnchanged(item.text, values[itemIndex])
            : isLikelyUntranslated(item.text, values[itemIndex]),
        );
        await Promise.all(
          unchanged.map(async (item) => {
            try {
              // Bypass the translator cache: the echoed English value may
              // already be cached from the batch above.
              const result = await translateWithLibre({
                q: item.text,
                source,
                target,
                requireChanged: true,
              });
              const retried = result?.translatedText;
              if (retried && !isUnchanged(item.text, retried)) {
                translated[item.batchIndex] = retried;
                setMemoryCache(item.cacheKey, retried);
                void cache.set("translations", item.cacheKey, retried, CACHE_TTL);
              }
            } catch {
              // Keep the provider's original value when every provider echoes.
            }
          }),
        );
      }
    }

    results.push(...translated);
  }
  if (options.rejectUntranslated && results.some((value, index) => isLikelyUntranslated(texts[index], value))) {
    throw new Error("Translation provider returned source prose");
  }
  if (options.requireChanged && options.throwOnFailure &&
      results.some((value, index) => texts[index] && (!value?.trim() || isUnchanged(texts[index], value)))) {
    throw new Error("Translation provider returned incomplete or unchanged text");
  }
  return target === 'or' ? results.map(repairOdia) : results;
};

export const translateLongText = async (text, lang = "en", options = {}) => {
  const target = normalizeLanguage(lang);
  if (!text || target.toLowerCase() === (options.source || "en")) return text;
  const chunks = splitText(text, getMaxTextLength());
  const translated = [];
  for (let index = 0; index < chunks.length; index += BATCH_SIZE) {
    const batch = chunks.slice(index, index + BATCH_SIZE);
    translated.push(
      ...(await Promise.all(
        batch.map((chunk) => translateChunk(chunk, target, options)),
      )),
    );
  }
  return translated.join("");
};

export const translateResult = async (result, lang = "en") => {
  const target = normalizeLanguage(lang);
  if (target.toLowerCase() === "en" || !result?.message) return result;
  return { ...result, message: await translateText(result.message, target) };
};

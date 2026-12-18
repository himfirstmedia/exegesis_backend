import { normalizeLanguage, translateMany } from '../../utils/translator.js';
import { buildLocalizedReference, localizeBookName, localizeReferenceText } from '../bible/bookNames.js';
import { timeDependency } from '../../services/requestTiming.js';

// Translate only what the list renders, not the article's hidden rich fields.
// Keep canonical rows intact for editing and full-detail navigation.
export const PREVIEW_FIELDS = {
  verse: { explanation: 80 },
  devotion: { title: 100, explanation: 240 },
  exegesis: { title: 100, teachingBody: 160 },
  journal: { title: 100, content: 280 },
  prologue: { keyTheme: 100, summary: 240 },
  explanation: { explanation: 280, learnMore: 200 },
  tool: { label: 100, description: 240 },
  plan: { title: 100, description: 160 },
};

export const excerpt = (value, limit) => {
  if (typeof value !== 'string') return value;
  const text = value.replace(/\s+/g, ' ').trim();
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  const prefix = characters.slice(0, limit).join('');
  const boundary = prefix.lastIndexOf(' ');
  return `${boundary > limit * 0.6 ? prefix.slice(0, boundary) : prefix}…`;
};

export const localizeListPreviews = async (rows, lang, kind, { allowSourceFallback = false } = {}) => {
  const language = normalizeLanguage(lang || 'en');
  const entries = [];
  const result = rows.map(row => {
    const preview = { contentLanguage: language };
    const fields = kind === 'verse' && !row.explanation
      ? row.application ? { application: 80 } : { reflection: 80 }
      : PREVIEW_FIELDS[kind];
    for (const [field, limit] of Object.entries(fields)) {
      preview[field] = excerpt(row[field], limit);
      if (typeof preview[field] === 'string' && preview[field].trim()) {
        entries.push({ preview, field, value: preview[field], limit });
      }
    }
    if (row.bookName) {
      preview.bookName = localizeBookName(row.bookName, language);
      preview.reference = buildLocalizedReference(row, language);
    }
    if (row.passageReference) {
      preview.reference = localizeReferenceText(row.passageReference, language);
    }
    return { ...row, preview };
  });
  if (language.toLowerCase() !== 'en' && entries.length) {
    let timer;
    try {
      const values = await timeDependency('translation', () => Promise.race([
        translateMany(entries.map(entry => entry.value), language, {
          throwOnFailure: true, retryUnchanged: true,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Admin preview translation timed out')), allowSourceFallback ? 1500 : 30000);
        }),
      ]));
      if (entries.some((_, index) => typeof values[index] !== 'string' || !values[index].trim())) {
        throw new Error('Admin preview translation was incomplete');
      }
      entries.forEach((entry, index) => {
        entry.preview[entry.field] = excerpt(values[index], entry.limit);
      });
    } catch (error) {
      if (!allowSourceFallback) throw error;
      for (const { preview } of entries) preview.contentLanguage = 'en';
    } finally {
      clearTimeout(timer);
    }
  }
  return result;
};

const warmQueue = new Map();
let warming = false;

// Warm the same excerpt strings that the list uses. The translator shares
// successful results through Redis, keyed by the source text.
export function warmExplanationPreviews(row, editorLanguage) {
  if (!row?.id) return;
  const configured = process.env.ADMIN_PREVIEW_WARM_LANGUAGES || '';
  const languages = [...new Set([editorLanguage, ...configured.split(',')]
    .map(code => normalizeLanguage(code)))].filter(code => code !== 'en').slice(0, 3);
  if (!languages.length) return;
  warmQueue.set(row.id, { row, languages });
  if (warmQueue.size > 32) warmQueue.delete(warmQueue.keys().next().value);
  if (warming) return;
  warming = true;
  setImmediate(async () => {
    try {
      while (warmQueue.size) {
        const [id, item] = warmQueue.entries().next().value;
        warmQueue.delete(id);
        for (const language of item.languages) {
          await localizeListPreviews([item.row], language, 'explanation').catch(() => {});
        }
      }
    } finally {
      warming = false;
    }
  });
}

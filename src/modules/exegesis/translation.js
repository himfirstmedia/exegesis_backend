import { normalizeLanguage, translateMany } from '../../utils/translator.js';
import { localizeTagLabels, splitTags } from '../../utils/localizedTags.js';
import { localizeStudiedWordGroups } from '../strongs/studiedWordTranslation.js';
import { bookCitationPattern, localizeReferenceText } from '../bible/bookNames.js';
import { protectUiText } from '../text-to-text-translation/ui-pack-translation.js';

const translateSessionPrompts = async (session, lang = 'en') => {
  const target = normalizeLanguage(lang);
  if (!session || target.toLowerCase() === 'en' || typeof session.lookPromptsJson !== 'string') {
    return session;
  }

  let prompts;
  try {
    prompts = JSON.parse(session.lookPromptsJson);
  } catch {
    return session;
  }

  if (!Array.isArray(prompts)) return session;

  const promptIndexes = [];
  const promptStrings = [];
  prompts.forEach((prompt, index) => {
    if (typeof prompt === 'string') {
      promptIndexes.push(index);
      promptStrings.push(prompt);
    }
  });

  if (!promptStrings.length) return session;

  try {
    const translations = await translateMany(promptStrings, target);
    const translatedPrompts = [...prompts];
    promptIndexes.forEach((promptIndex, translationIndex) => {
      if (typeof translations[translationIndex] === 'string') {
        translatedPrompts[promptIndex] = translations[translationIndex];
      }
    });

    return {
      ...session,
      lookPromptsJson: JSON.stringify(translatedPrompts),
    };
  } catch (error) {
    console.warn(`[exegesis] Prompt translation to ${target} failed:`, error.message);
    return session;
  }
};

const REVIEW_FIELDS = ['lookNotes', 'observations', 'lookQuestions', 'listenNotes',
  'listenQuestions', 'learnSummary', 'learnNotes', 'learnQuestions', 'abideTruth',
  'abideReflection', 'abidePrayer', 'abideApplication', 'applyPrinciple',
  'applyResponse', 'applyChallenge', 'applyTiming', 'applyResults'];
const structuredReviewFields = new Set(['lookNotes', 'observations', 'lookQuestions',
  'listenQuestions', 'learnQuestions', 'applyTiming', 'applyResults']);
const citationPattern = bookCitationPattern();

/** Translate review prose separately from the raw artifacts used by the editor. */
async function localizeReviewNotes(session, requestedLanguage) {
  const language = normalizeLanguage(requestedLanguage);
  if (!session || language === 'en') return {};
  const jobs = [];
  const visit = (value, assign) => {
    if (typeof value === 'string' && value.trim()) {
      jobs.push({ protectedText: protectUiText(value, citationPattern), assign });
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, translation => { value[index] = translation; }));
    } else if (value && typeof value === 'object') {
      Object.entries(value).forEach(([key, item]) => visit(item, translation => { value[key] = translation; }));
    }
  };
  const notes = {};
  if (typeof session.abideSelectedVerse === 'string') {
    notes.abideSelectedVerse = localizeReferenceText(session.abideSelectedVerse, language);
  }
  const storedJson = new Set();
  for (const field of REVIEW_FIELDS) {
    const value = session[field];
    if (typeof value !== 'string' || !value.trim()) continue;
    notes[field] = value;
    if (structuredReviewFields.has(field) && /^\s*[\[{]/.test(value)) {
      try {
        notes[field] = JSON.parse(value);
        storedJson.add(field);
      } catch { /* Review also supports older plain-text artifacts. */ }
    }
    visit(notes[field], translated => { notes[field] = translated; });
  }
  if (!jobs.length) return notes;
  let timer;
  const values = await Promise.race([
    translateMany(jobs.map(job => job.protectedText.text), language, {
      source: 'auto', preferGoogle: true, qualityRetry: true,
    }).catch(() => []),
    new Promise(resolve => { timer = setTimeout(() => resolve([]), 6000); }),
  ]).finally(() => clearTimeout(timer));
  jobs.forEach(({ protectedText, assign }, index) => {
    const value = protectedText.restore(values[index]);
    if (value) assign(localizeReferenceText(value, language));
  });
  for (const field of storedJson) notes[field] = JSON.stringify(notes[field]);
  return notes;
}

export async function localizeSessionForDisplay(session, language, review = false) {
  const tags = splitTags(session?.abideTags);
  const [localized, labels, [words], displayNotes] = await Promise.all([
    translateSessionPrompts(session, language),
    localizeTagLabels(tags, language),
    localizeStudiedWordGroups([session?.strongsWords], language),
    review ? localizeReviewNotes(session, language) : {},
  ]);
  return {
    ...localized,
    ...(tags.length && { displayTags: tags.map(tag => labels.get(tag)) }),
    ...(words.length && { displayStrongsWords: words }),
    ...(Object.keys(displayNotes).length && { displayNotes }),
  };
}

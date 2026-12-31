import { translateMany } from '../../utils/translator.js';

// The stored codes drive filters and edits. Only translate their UI labels.
const categories = new Map(Object.entries({
  intro: 'Introduction', 'whole-bible': 'Whole Bible', nt: 'New Testament',
  ot: 'Old Testament', book: 'Bible book', topical: 'Topical',
}));
const levels = new Map(Object.entries({
  easy: 'Easy', medium: 'Medium', hard: 'Hard',
  beginner: 'Beginner', intermediate: 'Intermediate', advanced: 'Advanced',
}));

export async function localizePlanLabels(plans, lang, options) {
  if (!lang || lang === 'en' || !plans.length) return plans;
  const labels = plans.map(plan => ({
    displayCategory: categories.get(plan?.category?.toLowerCase()) || plan?.category,
    displayDifficulty: levels.get(plan?.difficulty?.toLowerCase()) || plan?.difficulty,
  }));
  const sources = [...new Set(labels.flatMap(row => Object.values(row)).filter(Boolean))];
  if (!sources.length) return plans;
  const values = options ? await translateMany(sources, lang, options) : await translateMany(sources, lang);
  const lookup = new Map(sources.map((source, i) => [source, values[i] || source]));
  return plans.map((plan, i) => plan && {
    ...plan,
    ...Object.fromEntries(Object.entries(labels[i]).filter(([, value]) => value)
      .map(([key, value]) => [key, lookup.get(value)])),
  });
}

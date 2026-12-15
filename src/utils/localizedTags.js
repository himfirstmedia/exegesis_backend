import { normalizeLanguage, translateMany } from './translator.js';

export const splitTags = value => typeof value === 'string'
  ? value.split(',').map(tag => tag.trim()).filter(Boolean)
  : [];

/** Return display labels keyed by the original tag so filters and edits keep their identity. */
export async function localizeTagLabels(tags, language = 'en') {
  const unique = [...new Set(tags)];
  if (!unique.length) return new Map();

  const target = normalizeLanguage(language);
  // Bare labels such as Grace and Shepherd can be names or generic terms.
  // Give English-looking labels their Bible-study context, and return only
  // the label inside the brackets. Other scripts use source detection directly.
  const inputs = unique.map(tag => target !== 'en' && /^[\x20-\x7e]+$/.test(tag)
    ? `Bible study tag: [${tag}]` : tag);
  const options = { source: 'auto', preferGoogle: true, qualityRetry: true };
  let labels = [...unique];
  const translate = async () => {
    const values = await translateMany(inputs, target, options);
    labels = unique.map((tag, index) => {
      const value = values[index];
      const label = inputs[index] === tag ? value : value?.match(/[\[［【]([\s\S]+)[\]］】]/)?.[1];
      return label?.trim() || tag;
    });
    const retry = unique.flatMap((tag, index) =>
      inputs[index] !== tag && labels[index].toLowerCase() === tag.toLowerCase() ? [index] : []);
    if (retry.length) {
      const valuesWithoutContext = await translateMany(retry.map(index => unique[index]), target, options).catch(() => []);
      retry.forEach((index, position) => {
        labels[index] = valuesWithoutContext[position]?.trim() || labels[index];
      });
    }
    return labels;
  };
  let timer;
  const configuredBudget = Number(process.env.JOURNAL_TRANSLATION_TIMEOUT_MS);
  const budget = Number.isFinite(configuredBudget) && configuredBudget > 0 ? configuredBudget : 6000;
  const localized = await Promise.race([
    translate().catch(() => labels),
    new Promise(resolve => { timer = setTimeout(() => resolve([...labels]), budget); }),
  ]).finally(() => clearTimeout(timer));

  return new Map(unique.map((tag, index) => [tag, localized[index] || tag]));
}

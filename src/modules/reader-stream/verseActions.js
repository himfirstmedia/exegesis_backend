import { withWordStudyGloss } from '../strongs/surfaceText.js';

const pick = (value, keys) => Object.fromEntries(keys
  .filter(key => value?.[key] != null)
  .map(key => [key, value[key]]));
const text = value => typeof value === 'string' ? value.trim() : '';
const normalize = value => text(value).replace(/\s+/g, ' ');

function explain(study) {
  const introduction = text(study.studyMetadata?.introduction);
  const explanationText = text(study.exegesis?.explanationText) || text(study.explanation);
  const legacy = normalize(study.learnMore);
  // A flattened Learn More may be an introduction or conclusion, not application.
  const takeaways = study.studyMetadata?.takeaways ?? study.takeaways;
  const conclusion = text(study.studyMetadata?.finalThoughts) || text(study.finalThoughts);
  const repeatsConclusion = [conclusion, Array.isArray(takeaways) ? takeaways.join(' ') : takeaways]
    .some(value => normalize(value) === legacy);
  const applicationText = text(study.exegesis?.applicationText) || text(study.application) ||
    (!introduction && !repeatsConclusion ? text(study.learnMore) : '');
  return {
    ...((explanationText || applicationText) && { exegesis: {
      ...(explanationText && { explanationText }),
      ...(applicationText && { applicationText }),
    } }),
    ...(introduction && { studyMetadata: { introduction } }),
  };
}

function references(value) {
  if (typeof value === 'string') {
    if (!value.trimStart().startsWith('[')) return value;
    try { value = JSON.parse(value); }
    catch { return undefined; }
  }
  if (!Array.isArray(value)) return undefined;
  return value.filter(ref => ref?.reference || (ref?.bookName && ref.chapter && ref.verse))
    .map(ref => ({
      ...(ref.reference ? { reference: ref.reference } : pick(ref, ['bookName', 'chapter', 'verse'])),
      ...pick(ref, ['verseText']),
    }));
}

function wordStudy(item) {
  const word = item.surfaceTextGloss !== undefined ? item : withWordStudyGloss(item);
  const result = pick(word, ['sortOrder', 'surfaceTextGloss', 'surfaceTextOriginal',
    'surfaceText', 'displaySurfaceText', 'canonicalSurfaceText', 'customDefinition', 'strongsId', 'linkedHeadwords']);
  if (word.alignment === 'related') result.alignment = 'related';
  if (word.strongs) {
    result.strongs = pick(word.strongs, ['strongsId', 'originalWord', 'transliteration', 'language', 'crossReferences']);
    if (!text(word.customDefinition)) Object.assign(result.strongs, pick(word.strongs, ['shortDefinition']));
    for (const key of ['verseReferences', 'crossReferenceDetails']) {
      const refs = references(word.strongs[key]);
      if (refs?.length) result.strongs[key] = refs;
    }
  }
  return result;
}

const project = {
  explain,
  background: study => ({ studyMetadata: pick(study.studyMetadata, ['backgroundAuthor', 'backgroundContext']) }),
  strongs: study => ({ wordStudies: (study.wordStudies || []).filter(Boolean).map(wordStudy) }),
};

// Project after edition adaptation, before metadata collection and translation.
export function verseActionSource(study, action) {
  const content = project[action](study);
  return { source: { ...pick(study, ['bibleVersion']), ...content }, fields: Object.keys(content), atomicFields: [] };
}

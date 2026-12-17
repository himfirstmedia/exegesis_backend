import { contains, normalize } from './passage.js';
import { profile } from './profile.js';
import { annotateLink } from './data/links.js';

// Structural failures prevent publication. Editorial flags retain useful
// sourced material while exposing exactly which sections need review.
export function validateStudy(study, source, scripture, original, passage, unresolved) {
  if (!scripture || scripture !== study.verseText || !study.explanation?.trim() ||
      study.wordStudies.length !== (source.wordStudies?.length || 0)) return null;
  const issues = [];
  let invalidQuotation = false;
  const flag = (field, code) => issues.push({ field, code });
  const seen = new Set();
  function check(field, text, target = scripture, before = original) {
    if (!text?.trim()) return flag(field, 'missing');
    const key = normalize(text);
    if (key.length > 55 && seen.has(key)) flag(field, 'duplicate');
    seen.add(key);
    const incompleteQuote = /\b(?:for|of|the|and|to|with)\s*”\s+\w/.test(text) &&
      !/\b(?:expression|term|phrase|construction|as a) “[^”]+ of”/i.test(text);
    if (/^(?:undefined|null|NaN)$|“\s*$/.test(text) || incompleteQuote ||
        (text.match(/"/g)?.length || 0) % 2 ||
        (text.match(/“/g)?.length || 0) !== (text.match(/”/g)?.length || 0)) flag(field, 'check-grammar');
    for (const match of text.matchAll(/“([^”]+)”|"([^"]+)"/g)) {
      const phrase = match[1] || match[2];
      if (contains(target, phrase) || /^\s*\(BSB\)/.test(text.slice(match.index + match[0].length))) continue;
      const prefix = text.slice(0, match.index);
      if (field === 'studyMetadata.backgroundContext' && phrase === 'and he died' &&
          text.slice(match.index + match[0].length).startsWith(' (Genesis 5:5)')) continue;
      // An explicit claim about this edition must be verifiable. Ordinary
      // quotations can instead be definitions or material from another verse.
      if (/\b(?:the NKJV|this verse|the verse) (?:reads|says|states)[:,]?\s*$/i.test(prefix)) invalidQuotation = true;
      if (field.endsWith('.customDefinition') && (/\b(?:means?|meaning|refers to|literally|denotes?|translated as)\b/i.test(prefix) ||
          (/\([^)]*$/.test(prefix) && text[match.index + match[0].length] === ')'))
          && !/\b(?:verse|NKJV)\b/i.test(prefix)) continue;
      if (contains(before, phrase) || /\b(?:phrase|statement|words|verse reads)\s*$/i.test(prefix)) {
        flag(field, 'check-quotation');
      }
    }
  }
  for (const key of Object.keys(profile)) {
    const group = key.endsWith('Text') ? 'exegesis' : 'studyMetadata';
    check(`${group}.${key}`, study[group][key]);
  }
  for (const [name, field] of Object.entries({ practicalApps: 'applicationText', themes: 'themeName',
    takeaways: null, crossReferences: 'commentary', wordStudies: 'customDefinition' })) {
    if (!study[name].length) flag(name, 'missing');
    for (const [i, row] of study[name].entries()) {
      const path = `${name}.${i}`;
      if (name === 'wordStudies') {
        const prior = annotateLink(source, source.wordStudies[i]);
        if (row.strongsId !== prior.strongsId || row.id !== prior.id ||
            JSON.stringify(row.strongsIds) !== JSON.stringify(prior.strongsIds)) return null;
        if (!row.strongsId && !row.strongsIds?.length && !prior.studyKind) flag(path, 'missing-lemma');
        if (['exact', 'aligned', 'lemma'].includes(row.alignment)) {
          if (!contains(scripture, row.surfaceTextGloss)) return null;
        } else flag(path, 'check-heading');
      }
      if (name === 'crossReferences') {
        if (!row.referenceText) flag(path, 'unavailable-passage');
        check(`${path}.${field}`, row.commentary, row.referenceText, source.crossReferences[i].referenceText || '');
      } else check(field ? `${path}.${field}` : path, field ? row[field] : row);
    }
  }
  if (invalidQuotation) return null;
  if (unresolved.length) flag('exegesis.explanationText', 'unexplained-addition');
  study.generation.quality = {
    requiresReview: Boolean(issues.length), issues, unresolved,
    changes: passage.changes.reduce((counts, { kind }) => {
      counts[kind] = (counts[kind] || 0) + 1;
      return counts;
    }, {}),
  };
  return study;
}

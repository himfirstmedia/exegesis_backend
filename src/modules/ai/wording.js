import { splitSurfaceText } from '../strongs/surfaceText.js';
import { terms } from './terms.js';
import { tokenize, keys, normalize } from './passage.js';
import { withOriginalHeadword } from '../strongs/originalHeadword.js';
import { functional as functionWord, negative, incomplete, prosePattern } from './data/grammar.js';
import { associations, dictionary, equivalents, lexicalForms, linkedForms, paraphrases } from './data/idioms.js';
import { readerPhrases } from './data/readerPhrases.js';

function locations(tokens, pattern) {
  if (!pattern.length) return [];
  return tokens.flatMap((token, i) => token.key === pattern[0] &&
    pattern.every((word, j) => tokens[i + j]?.key === word) ? [i] : []);
}

const roman = value => value?.normalize('NFKD').toLowerCase().replace(/[^a-z]/g, '');
function heading(row) {
  const text = row.surfaceText.trim().replace(/^[•*]\s*/, '');
  const split = splitSurfaceText(text, { compactDash: true });
  if (split.original || !text.includes(' ')) return split;
  const lemma = withOriginalHeadword({ strongsId: row.strongsId });
  const suffix = text.split(/\s+/).at(-1);
  const knownGloss = normalize(text.slice(0, -suffix.length));
  const linked = linkedForms[row.strongsId] || [];
  const simplified = value => roman(value)?.replace(/ow/g, 'o').replace(/uw/g, 'u');
  if ([lemma.transliteration, row.strongs?.transliteration].some(value => value &&
      (roman(value) === roman(suffix) || (Array.isArray(linked) && linked.some(([a]) => a === knownGloss) &&
        simplified(value) === simplified(suffix))))) {
    return { gloss: text.slice(0, -suffix.length).trim(), original: suffix };
  }
  return split;
}


export function editionWording(source, target) {
  const from = tokenize(source);
  const to = tokenize(target);
  const span = (start, end) => target.slice(to[start].start, to[end - 1].end);
  const targetWords = new Set(to.map(t => t.key));
  const present = phrase => locations(to, keys(phrase)).length > 0 ||
    targetWords.has(`${normalize(phrase)}'s`);
  const changed = phrase => locations(from, keys(phrase)).length > 0 && !present(phrase);
  // Look up only phrases actually requested by the study, rather than
  // scanning the entire dictionary for every verse and cross-reference.
  function replacement(key) {
    const alternative = equivalents.get(key);
    if (!alternative || !changed(key)) return null;
    const pattern = keys(alternative);
    const [i] = locations(to, pattern);
    return i == null ? null : span(i, i + pattern.length);
  }

  // Find unique shared context on each side of an exact source phrase.
  // Reordered, repeated, or unanchored spans are not positional matches.
  function boundary(index, left) {
    const length = left ? index : from.length - index;
    if (!length) return left ? 0 : to.length;
    for (let n = Math.min(4, length); n > 0; n--) {
      const context = left ? from.slice(index - n, index) : from.slice(index, index + n);
      const hits = locations(to, context.map(t => t.key));
      if (hits.length === 1) return hits[0] + (left ? n : 0);
    }
    return -1;
  }

  function align(phrase, definition = '') {
    const pattern = keys(phrase);
    const key = pattern.join(' ');
    const known = replacement(key);
    if (known) return known;
    if ((key === 'crush' || key === 'strike') && changed('crush') && changed('strike') &&
        locations(to, ['bruise']).length === 2) return 'bruise';
    const found = locations(from, pattern);
    if (found.length !== 1 || present(phrase)) return null;
    const start = boundary(found[0], true);
    const end = boundary(found[0] + pattern.length, false);
    if (start < 0 || end <= start || Math.abs(end - start - pattern.length) > 2) return null;
    const result = span(start, end);
    const selected = to.slice(start, end).map(t => t.key);
    if (/[;:?!]/.test(result) || selected.some(negative) !== pattern.some(negative)) return null;
    const recurring = Object.hasOwn(associations, key) && associations[key].includes(selected.join(' '));
    if (recurring && !incomplete.test(selected.at(-1)) && !functionWord.test(selected[0]) &&
        (!definition || !functionWord.test(selected.at(-1)))) return result;
    if (pattern.length === 1) {
      // Require independent evidence from the definition or the learned
      // parallel-edition terms. Never attach a name's ID to a pronoun.
      if (selected.length !== 1 || functionWord.test(key) || functionWord.test(selected[0]) ||
          (terms.get(key) !== selected[0] && !keys(definition.split(/[.!?]/)[0]).includes(selected[0]))) return null;
    } else if (!selected.some(w => !functionWord.test(w) && pattern.includes(w))) {
      return null;
    }
    if (incomplete.test(selected.at(-1))) return null;
    if (definition && (functionWord.test(selected.at(-1)) || /^(he|she|they|we|i)$/.test(selected[0]))) return null;
    return result;
  }

  function variant(phrase) {
    const label = normalize(phrase);
    if (!paraphrases.has(label) || present(label) || changed(label)) return null;
    const choices = new Set();
    for (const [before, after] of paraphrases.get(label)) {
      if (locations(from, keys(before)).length !== 1) continue;
      const pattern = keys(after);
      const matches = locations(to, pattern);
      if (matches.length !== 1) continue;
      // A range can contain each anchor in a different verse.
      if (source.includes('\n') || target.includes('\n')) {
        const lines = target.split('\n');
        const paired = source.split('\n').some((line, i) =>
          locations(tokenize(line), keys(before)).length && locations(tokenize(lines[i] || ''), pattern).length);
        if (!paired) continue;
      }
      // Learned variants must also pass the normal context alignment.
      if (normalize(align(before) || '') !== after &&
          !readerPhrases.some(([l, a, b]) => l === label && a === before && b === after)) continue;
      choices.add(span(matches[0], matches[0] + pattern.length));
    }
    return choices.size === 1 ? [...choices][0] : null;
  }

  function adapt(text) {
    if (!source || !text) return text;
    const adaptProse = part => {
      // Editors sometimes introduce a verbatim phrase without quotation marks.
      const marked = part.replace(/\b(the (?:phrase|words|expression|statement)\s+)([^.;:!?\n]{2,150})/gi,
        (whole, label, body) => {
          const tokens = tokenize(body);
          for (let n = Math.min(14, tokens.length); n >= 2; n--) {
            const fragment = body.slice(0, tokens[n - 1].end);
            if (!locations(from, keys(fragment)).length) continue;
            // Never shorten a source phrase just to force a match. Otherwise
            // "together for good" can end up quoted as "together for".
            const mapped = align(fragment);
            if (mapped) return `${label}“${mapped}”${body.slice(fragment.length)}`;
            break;
          }
          return whole;
        });
      // Only grammar-compatible pairs may change ordinary prose. For example,
      // "get out of" cannot safely replace "leave" in "leave behind".
      return marked.replace(prosePattern, (whole, article, term, offset) => {
        const key = term.toLowerCase();
        const form = replacement(key);
        if (!form) return whole;
        if (key === 'formless' && (article || !/\b(?:is|was|were|remained|being)\s+$/i.test(marked.slice(0, offset)))) return whole;
        const prefix = article ? article[0] + (/^[aeiou]/i.test(form) ? 'n ' : ' ') : '';
        if (key === 'sky') return form;
        return prefix + (/^[A-Z]/.test(term) ? form[0].toUpperCase() + form.slice(1) : form.toLowerCase());
      });
    };
    // Do not change quotations belonging to other references or definitions.
    return text.split(/(“[^”\n]+”|"[^"\n]+"|(?<!\w)'[^'\n]+'(?!\w)|‘[^’\n]+’)/gu)
      .map((part, index) => {
        if (!(index % 2)) return adaptProse(part);
        const phrase = part.slice(1, -1);
        const alternative = variant(phrase);
        if (!alternative && !changed(phrase)) return part;
        const mapped = alternative || (normalize(phrase) === normalize(source) ? target : align(phrase));
        if (!mapped) {
          // A trailing period inside the quote made the sentence segmenter
          // discard the attribution as if it belonged to the next sentence.
          const stop = phrase.match(/[.!?]$/)?.[0];
          return stop ? `“${phrase.slice(0, -1)}” (BSB)${stop}` : `${part} (BSB)`;
        }
        const punctuation = phrase.match(/[.!?,;:]$/)?.[0] || '';
        return `“${mapped.replace(/[.!?,;:]$/, '')}${punctuation}”`;
      }).join('');
  }

  function study(row) {
    if (!row.surfaceText || !source) return row;
    const { gloss, original } = heading(row);
    if (!gloss) return row;
    const exact = locations(to, keys(gloss)).length > 0;
    const id = row.strongsIds?.length > 1 ? null : (row.strongsId || row.strongsIds?.[0])?.replace(/^([HG])0+/, '$1');
    const learned = Object.hasOwn(linkedForms, id) ? linkedForms[id] : [];
    const sensesInHeading = gloss.split(/\s*\/\s*|\s*\(|\)/).map(normalize).filter(Boolean);
    const learnedMatches = new Set(learned.filter(([a, b]) =>
      sensesInHeading.includes(a) && locations(from, keys(a)).length === 1 &&
      locations(to, keys(b)).length === 1 && (a === b || !locations(from, keys(b)).length) &&
      !functionWord.test(keys(b).at(-1)) && !keys(gloss).some(negative)).map(([, b]) => b));
    const forms = Object.hasOwn(lexicalForms, id) ? lexicalForms[id].filter(form =>
      locations(to, keys(form)).length && (!keys(gloss).some(negative) || keys(form).some(negative))) : [];
    const anchored = exact ? null : align(gloss, `${row.strongs?.shortDefinition || ''} ${row.customDefinition || ''}`);
    const options = Object.hasOwn(dictionary, id) ? dictionary[id] : [];
    // Historic renderings are evidence only when the target introduces that
    // form and the source gloss or authored definition supports the same sense.
    const senses = tokenize((row.customDefinition || '').split(/[.!?;]/)[0]);
    const supported = options.filter(form => !locations(from, keys(form)).length &&
      locations(to, keys(form)).length === 1 && !functionWord.test(form) &&
      !/^(?:into|out|up|down|near|away|off|over|under|after|before|back|upon|through|against|again|about|very|well|bad|good)$/.test(form) &&
      keys(gloss).some(key => negative(key)) === keys(form).some(negative) &&
      (locations(tokenize(gloss), keys(form)).length ||
        (changed(gloss) && locations(senses, keys(form)).length && /^(?:means?|meaning|refers to|literally|to )/i.test(row.customDefinition))));
    // Prefer a complete anchored phrase over just its headword. Never use
    // a dictionary sense to drop a qualification or a negative command.
    const singleSense = keys(gloss).length === 1 || sensesInHeading.some(s => forms.includes(s)) ||
      learnedMatches.has(forms[0]) || forms.includes(normalize(anchored || ''));
    let linked = null;
    if (forms.length === 1 && singleSense && (!anchored || forms.includes(normalize(anchored)))) linked = forms[0];
    else if (!anchored && learnedMatches.size === 1) linked = [...learnedMatches][0];
    else if (!anchored && supported.length === 1 && !keys(gloss).some(negative)) linked = supported[0];
    const mapped = exact ? gloss : linked || anchored;
    const sourceOnly = !mapped && changed(gloss);
    const start = mapped && locations(to, keys(mapped))[0];
    const literal = !exact && start != null ? span(start, start + keys(mapped).length) : mapped;
    const display = literal ? literal[0].toUpperCase() + literal.slice(1) : sourceOnly ? `${gloss} (BSB)` : gloss;
    const alignment = exact ? 'exact' : linked ? 'lemma' : mapped ? 'aligned' : sourceOnly ? 'source' : 'related';
    return {
      ...row, alignment, canonicalSurfaceText: row.surfaceText,
      surfaceText: [display, original].filter(Boolean).join(' — '),
      surfaceTextGloss: display, surfaceTextOriginal: original,
    };
  }
  // When the selected paragraph never mentions the changed wording, use one
  // short, authored lexical explanation anchored to the actual NKJV phrase.
  function explainTerm(paragraph, studies) {
    const existing = tokenize(paragraph);
    const changedStudies = studies.filter(row => ['lemma', 'aligned'].includes(row.alignment) && row.surfaceTextGloss &&
      !row.surfaceTextGloss.endsWith('(BSB)') && present(row.surfaceTextGloss));
    if (changedStudies.some(row => locations(existing, keys(row.surfaceTextGloss)).length)) return '';
    for (const row of changedStudies) {
      const definition = row.customDefinition?.trim().match(/^(Means|Meaning|Refers to) (.+[.!?])$/i);
      if (!definition || definition[2].length > 110) continue;
      const pattern = keys(row.surfaceTextGloss);
      const [i] = locations(to, pattern);
      if (i == null) continue;
      const phrase = span(i, i + pattern.length);
      if (locations(tokenize(definition[2]), pattern).length) continue;
      const verb = /^refers/i.test(definition[1]) ? 'refers to' : 'means';
      return `Here “${phrase}” ${verb} ${definition[2].replace(/; (?=\w+ing\b)/, ', ')}`;
    }
    return '';
  }
  return { adapt, study, explainTerm };
}

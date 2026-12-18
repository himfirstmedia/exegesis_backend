// Read-only training run. Only fitted coefficients and sizes leave the process.
import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import { prisma } from '../src/config/db.js';
import { cache } from '../src/services/cacheService.js';
import { hasNkjv, getVerses } from '../src/modules/bible-translations/service.js';
import { sharedStudyReaders } from '../src/modules/shared-study/client.js';
import { candidates, predict, similarity, terms, words, summarize } from '../src/modules/ai/sentences.js';

function parse(block) {
  const lines = block.split(/\r?\n/).map(s => s.trim()).filter(s => s && !/^_+$/.test(s));
  const match = lines.shift()?.match(/^Genesis (\d+:\d+) NKJV$/i);
  if (!match) return null;
  const result = { ref: match[1] };
  const sections = [
    ['scripture', /^Section 2 .*/], ['explanationText', /^Section 3 .*/],
    ['introduction', /^Full Background.*/],
    [null, /^\* Author:?\s*/], ['backgroundAuthor', /^\* Book:?\s*/],
    ['backgroundBook', /^\* Context:?\s*/], ['backgroundContext', /^Detailed Strong.*/],
    ['definitions', /^(5|Five) Practical.*/], ['actions', /^Biblical Insights.*/],
    [null, /^Key Themes.*/], ['themes', /^Cross References.*/],
    ['references', /^Final Thoughts/], ['finalThoughts', /^(3|Three) Takeaways/],
    ['takeaways', null],
  ];
  for (const [key, boundary] of sections) {
    const end = boundary ? lines.findIndex(s => boundary.test(s)) : lines.length;
    if (end < 0) throw new Error(`Missing ${boundary} in ${result.ref}`);
    const values = lines.splice(0, end);
    if (key) result[key] = ['actions', 'definitions', 'references', 'themes', 'takeaways'].includes(key)
      ? values.map(s => s.replace(/^(?:\*|\d+\.)\s*/, ''))
      : values.join('\n').replace(/^Practical Introduction to Verse:?\s*/i, '');
    if (boundary) {
      const rest = lines.shift().replace(boundary, '').trim();
      if (rest) lines.unshift(rest);
    }
  }
  const parts = result.explanationText.split(/\n(?:Application:?\s*|(?=The application ))| (?=For believers(?: today)?,)/i);
  result.explanationText = parts.shift();
  result.applicationText = parts.join(' ');
  return result;
}

const quantile = (values, fraction) => [...values].sort((a,b) => a-b)[Math.floor(values.length * fraction)];
const stats = values => [0.1, 0.5, 0.9].map(q => quantile(values, q));
const sizes = texts => stats(texts.map(words));

// Ridge regression on sentence/target overlap. Aggregate X'X and X'y rather
// than copying the paired corpus into the runtime model.
function fit(pairs, key) {
  const samples = pairs.flatMap(({ source, target }) => {
    const goal = terms(target[key]);
    return candidates(source[key], target.scripture).map(row => ({
      x: row.features, y: similarity(row.tokens, goal),
    }));
  });
  const weights = samples[0].x.map(() => 0);
  const matrix = weights.map((_, i) => weights.map((__, j) =>
    samples.reduce((sum, { x }) => sum + x[i] * x[j], i === j ? 1 : 0)));
  const rhs = weights.map((_, i) => samples.reduce((sum, { x, y }) => sum + x[i] * y, 0));
  for (let pass = 0; pass < 250; pass++) {
    for (let i = 0; i < weights.length; i++) {
      weights[i] += (rhs[i] - predict(matrix[i], weights)) / matrix[i][i];
    }
  }
  const [, target, high] = sizes(pairs.map(p => p.target[key]));
  return { target, high, weights: weights.map(n => +n.toFixed(6)) };
}

const blocks = (await readFile(process.argv[2], 'utf8')).split('Section 1 - Mention the Verse').slice(1);
// Editorial exclusion, independent of XML matching. The 5:20 study describes
// Methuselah instead of Jared. Even a corrected quotation cannot clear it.
const eligible = blocks.filter(block => !/^\s*Genesis\s+0*5\s*:\s*0*20\b/i.test(block));
const parsed = eligible.map(parse).filter(Boolean);
const unique = parsed.filter(row => parsed.filter(other => other.ref === row.ref).length === 1);
if (!hasNkjv()) throw new Error('Provide EnglishNKJBible.xml in the translation directory or set BIBLE_NKJV_XML_PATH before training');
const scripture = new Map();
try {
  for (let chapter = 1; chapter <= 15; chapter++) {
    const { verses } = await getVerses('NKJV', 'Genesis', chapter);
    for (const verse of verses) scripture.set(`${chapter}:${verse.verseNumber}`, verse.text);
  }
} finally { cache.disconnect(); }
const normalize = text => text.toLowerCase().replace(/[^a-z0-9]/g, '');
const verified = unique.filter(t => scripture.has(t.ref) && normalize(t.scripture) === normalize(scripture.get(t.ref)));
const rows = await sharedStudyReaders(prisma).verseExplanation.findMany({
  where: { bookName: 'Genesis', chapter: { lte: 15n }, bibleVersion: { in: ['BSB', 'Berean'] } },
  include: { exegesis: true, studyMetadata: true, wordStudies: true, themes: true, practicalApps: true, crossReferences: true },
}).finally(() => prisma.$disconnect());
const byRef = new Map(rows.map(row => [`${row.chapter}:${row.verseNumber}`, row]));
const pairs = verified.filter(t => byRef.has(t.ref)).map(target => {
  const row = byRef.get(target.ref);
  return { target, row, source: { ...row.exegesis, ...row.studyMetadata } };
});
console.log({ blocks: blocks.length, excludedGenesis5v20: blocks.length - eligible.length,
  eligibleNkjv: parsed.length, unique: unique.length, matched: pairs.length });
if (pairs.some(p => p.target.ref === '5:20')) throw new Error('Excluded study entered the corpus');
const model = {};
for (const key of ['explanationText','applicationText','introduction','backgroundAuthor','backgroundBook','backgroundContext','finalThoughts']) {
  const valid = pairs.filter(p => p.target[key] && p.source[key]?.trim());
  const training = valid.filter(p => Number(p.row.chapter) < 13);
  const test = valid.filter(p => Number(p.row.chapter) >= 13);
  if (!training.length || !test.length) throw new Error(`Insufficient pairs for ${key}`);
  const profile = fit(training, key);
  const predicted = test.map(p => summarize(p.source[key], p.target.scripture, profile));
  const overlap = predicted.map((text, i) => similarity(terms(text), terms(test[i].target[key])));
  console.log(key, valid.length, 'BSB', sizes(valid.map(p => p.source[key])), 'NKJV', sizes(valid.map(p => p.target[key])),
    'sentences', stats(valid.map(p => candidates(p.target[key], '').length)), 'held out', test.length, sizes(predicted),
    'mean term overlap', (overlap.reduce((a,b) => a+b, 0) / test.length).toFixed(3));
  model[key] = fit(valid, key);
}
for (const [key, relation, field] of [['actions','practicalApps','applicationText'],['themes','themes','themeName'],
  ['references','crossReferences','commentary'],['definitions','wordStudies','customDefinition'],['takeaways']]) {
  const target = pairs.map(p => p.target[key]);
  const source = pairs.map(p => relation ? p.row[relation].map(r => r[field] || '') : JSON.parse(p.source.takeaways || '[]'));
  console.log(key, 'counts', stats(source.map(a => a.length)), stats(target.map(a => a.length)),
    'words', sizes(source.flat()), sizes(target.flat()));
}
await writeFile(new URL('../src/modules/ai/profile.js', import.meta.url),
  '// Generated by scripts/train-nkjv.mjs. No source text or identifiers.\n' +
  `export const profile = {\n${Object.entries(model).map(([k,v]) => `  ${k}: ${JSON.stringify(v)},`).join('\n')}\n};\n`);

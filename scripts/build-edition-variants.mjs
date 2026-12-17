import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import { getBooks, getVerses, hasNkjv } from '../src/modules/bible-translations/service.js';
import { prisma } from '../src/config/db.js';
import { cache } from '../src/services/cacheService.js';
import { splitSurfaceText } from '../src/modules/strongs/surfaceText.js';
import { functional, incomplete, negative } from '../src/modules/ai/data/grammar.js';
import { keys, normalize } from '../src/modules/ai/passage.js';

const variants = new Map();
const forms = new Map();
const evidence = new Map();
const directory = new URL('../src/modules/ai/data/', import.meta.url);
const order = (a, b) => a.localeCompare(b, 'en');
const allowed = words => words.length && words.length <= 4 &&
  words.every(w => /^[a-z]+$/.test(w) && !negative(w)) &&
  words.some(w => w.length >= 3 && !functional.test(w)) && !incomplete.test(words.at(-1));

// Map a short gap using unchanged context on BOTH sides. Discard repeated
// anchors: two alternative locations in a verse cannot disambiguate a quote.
function gaps(words) {
  const result = new Map();
  for (let i = 0; i < words.length; i++) {
    for (let end = i + 1; end <= Math.min(words.length, i + 4); end++) {
      if (words.length - (end - i) < 4) continue;
      const key = `${words.slice(Math.max(0, i - 2), i).join(' ')}|${words.slice(end, end + 2).join(' ')}`;
      result.set(key, result.has(key) ? null : words.slice(i, end));
    }
  }
  return result;
}

function collect(verses, studies, reference) {
  const [bsb, nkjv, ...others] = verses;
  const target = gaps(nkjv);
  const alternatives = others.map(gaps);
  const source = gaps(bsb);
  const local = new Map();
  for (const [context, left] of source) {
    const right = target.get(context);
    if (!left || !right || !allowed(left) || !allowed(right)) continue;
    const a = left.join(' '), b = right.join(' ');
    if (a === b || left[0] === right[0] || left.at(-1) === right.at(-1)) continue;
    local.set(a, local.has(a) ? null : b);
    for (const alt of alternatives) {
      const candidate = alt.get(context);
      if (!candidate || !allowed(candidate)) continue;
      const label = candidate.join(' ');
      if (label === a || label === b || functional.test(candidate[0]) ||
          functional.test(left[0]) || functional.test(right[0])) continue;
      // Require two independent occurrences, not just two editions of one verse.
      const key = JSON.stringify([label, a, b]);
      if (!evidence.has(key)) evidence.set(key, new Set());
      evidence.get(key).add(reference);
    }
  }
  for (const row of studies || []) {
    if (row.strongLinks.length !== 1) continue;
    const id = row.strongLinks[0].strongsId;
    const gloss = normalize(splitSurfaceText(row.surfaceText).gloss);
    if (!allowed(gloss.split(' ')) || !/^[HG]\d+$/.test(id)) continue;
    const form = local.get(gloss) || gloss;
    if (!` ${bsb.join(' ')} `.includes(` ${gloss} `) || !` ${nkjv.join(' ')} `.includes(` ${form} `)) continue;
    if (!forms.has(id)) forms.set(id, new Map());
    const entries = forms.get(id);
    const pair = JSON.stringify([gloss, form]);
    if (!entries.has(pair)) entries.set(pair, new Set());
    entries.get(pair).add(reference);
  }
}

async function save(name, data) {
  const lines = [...data.keys()].sort(order).map(k => `  ${JSON.stringify(k)}: ${JSON.stringify(data.get(k))}`);
  await writeFile(new URL(`${name}.json`, directory), `{\n${lines.join(',\n')}\n}\n`);
  console.log(name, lines.length, 'keys,', [...data.values()].reduce((n, v) => n + v.length, 0), 'pairs');
}

try {
  if (!hasNkjv()) throw Error('Configure NKJV XML before building variants');
  for (const { bookName, chaptersCount } of await getBooks('NKJV')) {
    const rows = await prisma.verseExplanation.findMany({
      where: { bookName, bibleVersion: { in: ['BSB', 'Berean'] }, verseEnd: null },
      select: { chapter: true, verseNumber: true, sharedStudy: { select: {
        words: { select: { surfaceText: true, strongLinks: { select: { strongsId: true } } } },
      } } },
    });
    const byVerse = new Map(rows.map(r => [`${r.chapter}:${r.verseNumber}`, r.sharedStudy?.words]));
    for (let c = 1; c <= chaptersCount; c++) {
      const editions = await Promise.all(['BSB', 'NKJV', 'KJV', 'ASV', 'YLT', 'Darby'].map(async id =>
        new Map((await getVerses(id, bookName, c)).verses.map(v => [Number(v.verseNumber), keys(v.text || '')]))));
      for (const n of editions[0].keys()) {
        if (bookName === 'Genesis' && c === 5 && n === 20) continue;
        if (!editions[1].has(n)) continue;
        collect(editions.map(m => m.get(n) || []), byVerse.get(`${c}:${n}`), `${bookName} ${c}:${n}`);
      }
    }
  }
} finally {
  cache.disconnect();
  await prisma.$disconnect();
}
for (const [key, refs] of evidence) {
  if (refs.size < 2) continue;
  const [label, a, b] = JSON.parse(key);
  if (!variants.has(label)) variants.set(label, []);
  variants.get(label).push([a, b]);
}
const linked = new Map();
for (const [id, entries] of forms) {
  const pairs = [...entries].filter(([, refs]) => refs.size >= 2).map(([pair]) => JSON.parse(pair));
  if (pairs.length) linked.set(id, pairs);
}
await save('paraphrases', variants);
await save('linkedForms', linked);

// Offline only. No commentary or complete verse pairs are exported.
import 'dotenv/config';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { getBooks, getVerses, hasNkjv } from '../src/modules/bible-translations/service.js';
import { cache } from '../src/services/cacheService.js';
import { analyzePassage, normalize, keys } from '../src/modules/ai/passage.js';
import { functional, negative } from '../src/modules/ai/data/grammar.js';

const directory = new URL('../src/modules/ai/data/', import.meta.url);
const base = 'https://raw.githubusercontent.com/openscriptures/strongs/0acd2f251c2d35ff8db2dece4e0593979d3ac223';
const vocabulary = new Set();
const pairs = new Map();
const meaningful = phrase => phrase.split(' ').some(w => w.length >= 3 && !functional.test(w));
const safe = phrase => /^[a-z' ]+$/.test(phrase) && phrase.split(' ').length <= 5 &&
  meaningful(phrase) && !phrase.split(' ').some(negative);

async function save(name, entries) {
  const lines = entries.map(([key, value]) => `  ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
  await writeFile(new URL(`${name}.json`, directory), `{\n${lines.join(',\n')}\n}\n`);
  console.log(name, entries.length);
}

async function dictionary(name, size) {
  const response = process.argv[2] ? null : await fetch(`${base}/${name}/strongs-${name}-dictionary.js`);
  if (response && !response.ok) throw Error(`Unable to read ${name} dictionary`);
  const text = response ? await response.text() : await readFile(`${process.argv[2]}/${name}.js`, 'utf8');
  const entries = Object.entries(JSON.parse(text.match(/=\s*(\{[\s\S]*\})\s*;\s*module\.exports\s*=/)?.[1]));
  if (entries.length !== size) throw Error(`Unexpected ${name} dictionary size`);
  const result = [];
  for (const [id, item] of entries) {
    const forms = (item.kjv_def || '').split(/\.(?: |$)/)[0].split(/[,;]/)
      .map(part => part.trim().toLowerCase())
      .filter(part => safe(part) && vocabulary.has(part));
    if (forms.length) result.push([id, [...new Set(forms)].sort()]);
  }
  await save(name, result.sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1))));
}

if (!hasNkjv()) throw Error('Configure NKJV XML before building vocabulary');
await mkdir(directory, { recursive: true });
let total = 0;
try {
  for (const { bookName, chaptersCount } of await getBooks('NKJV')) {
    for (let chapter = 1; chapter <= chaptersCount; chapter++) {
      const [bsb, nkjv] = await Promise.all(['BSB', 'NKJV'].map(async version =>
        new Map((await getVerses(version, bookName, chapter)).verses.map(v => [Number(v.verseNumber), v.text]))));
      for (const [number, target] of nkjv) {
        if (bookName === 'Genesis' && chapter === 5 && number === 20) continue;
        const source = bsb.get(number);
        if (!source || !target) continue;
        total++;
        const tokens = keys(target);
        for (let i = 0; i < tokens.length; i++) {
          for (let n = 1; n <= 3 && i + n <= tokens.length; n++) vocabulary.add(tokens.slice(i, i + n).join(' '));
        }
        const seen = new Set();
        for (const { kind, before, after } of analyzePassage(source, target).changes) {
          const a = normalize(before), b = normalize(after);
          if (kind !== 'changed' || !safe(a) || !safe(b) || seen.has(a) ||
              /[;:!?.,]/.test(before + after) || before === source || after === target) continue;
          seen.add(a);
          if (!pairs.has(a)) pairs.set(a, new Map());
          const counts = pairs.get(a);
          counts.set(b, (counts.get(b) || 0) + 1);
        }
      }
    }
  }
} finally { cache.disconnect(); }
console.log('parallel verses', total);
// These are hints only. At runtime both ends of the local gap must agree.
const recurring = [];
for (const [a, counts] of pairs) {
  const options = [...counts].filter(([, n]) => n >= 3).map(([b]) => b).sort();
  if (options.length) recurring.push([a, options]);
}
await Promise.all([save('equivalents', recurring.sort(([a],[b]) => a.localeCompare(b, 'en'))),
  dictionary('hebrew', 8674), dictionary('greek', 5523)]);

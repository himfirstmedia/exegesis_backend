import { writeFile } from 'node:fs/promises';

// Pin the source so rebuilding the bundled fallback is reproducible.
const source = 'https://raw.githubusercontent.com/openscriptures/strongs/0acd2f251c2d35ff8db2dece4e0593979d3ac223';
const datasets = [
  { language: 'hebrew', prefix: 'H', script: /\p{Script=Hebrew}/u, size: 8674 },
  { language: 'greek', prefix: 'G', script: /\p{Script=Greek}/u, size: 5523 },
];

const sections = await Promise.all(datasets.map(async ({ language, prefix, script, size }) => {
  const response = await fetch(`${source}/${language}/strongs-${language}-dictionary.js`);
  if (!response.ok) throw new Error(`Unable to download ${language} lexicon: HTTP ${response.status}`);
  // The upstream modules wrap a JSON object in a variable declaration.
  // Parse only the JSON; never execute downloaded JavaScript.
  const text = await response.text();
  const json = text.match(/=\s*(\{[\s\S]*\})\s*;\s*module\.exports\s*=/)?.[1];
  const entries = Object.entries(JSON.parse(json));
  if (entries.length !== size) throw new Error(`Unexpected ${language} lexicon size: ${entries.length}`);
  return entries.sort(([a], [b]) => Number(a.slice(1)) - Number(b.slice(1))).map(([id, entry]) => {
    if (!new RegExp(`^${prefix}[1-9]\\d*$`).test(id) || !script.test(entry.lemma)) {
      throw new Error(`Unexpected ${language} headword for ${id}`);
    }
    const transliteration = entry.xlit ?? entry.translit ?? '';
    return `  ${JSON.stringify(id)}: ${JSON.stringify([entry.lemma.normalize('NFC'), transliteration.normalize('NFC')])}`;
  });
}));

await writeFile(new URL('../src/modules/strongs/data/headwords.json', import.meta.url),
  `{\n${sections.flat().join(',\n')}\n}\n`);

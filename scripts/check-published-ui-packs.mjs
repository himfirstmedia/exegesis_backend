// Read the deployed index, not the working tree: a mobile release can lag
// behind the branch that runs this check.
import { uiLanguages, validUiText } from '../src/modules/text-to-text-translation/ui-pack-data.js';

const base = new URL('/translation/ui-packs/', process.argv[2]);
const read = async url => {
  const response = await fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
};
const source = await read(new URL('source', base));
if (!source.texts?.length || !/^[0-9a-f]{12}$/.test(source.revision)) throw new Error('Invalid source');
const pending = uiLanguages.filter(code => code !== 'en');
const total = pending.length;
let passed = 0;
await Promise.all(Array.from({ length: 3 }, async () => {
  while (pending.length) {
    const language = pending.shift();
    try {
      const manifest = await read(new URL(`${language}/manifest?sourceRevision=${source.revision}`, base));
      if (manifest.status !== 'ready' || manifest.language !== language || manifest.revision !== source.revision ||
          manifest.totalTexts !== source.texts.length || !manifest.url) throw new Error('Invalid manifest');
      const pack = await read(new URL(manifest.url, base));
      if (pack.schemaVersion !== 1 || pack.language !== language || pack.revision !== source.revision ||
          pack.translations?.length !== source.texts.length) throw new Error('Invalid file');
      const invalid = source.texts.findIndex((text, i) => !validUiText(text, pack.translations[i]));
      if (invalid !== -1) throw new Error(`Missing text or invalid placeholder at #${invalid}`);
      passed++;
    } catch (error) {
      console.error(language, error.message);
      process.exitCode = 1;
    }
  }
}));
console.log(`${source.revision}: ${passed}/${total} language files verified, ${source.texts.length} strings each`);

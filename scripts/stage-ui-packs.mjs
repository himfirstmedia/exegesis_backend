// Stage the validated mobile bundles without advancing shared carry records.
import 'dotenv/config';
import fs from 'node:fs';
import { uiSource, uiLanguages, uiPackKeys, completeUiPack } from '../src/modules/text-to-text-translation/ui-pack-data.js';
import { buildUiPack } from '../src/modules/text-to-text-translation/ui-pack-builder.js';
import { readUiPackObject } from '../src/services/objectStorage.js';
import { cache } from '../src/services/cacheService.js';

const dir = new URL('../../app/src/services/translation/offline/', import.meta.url);
const revision = uiSource.revision;
try {
  if (process.argv[2] !== revision || !fs.readFileSync(new URL('index.ts', dir), 'utf8').includes(`revision = '${revision}'`)) {
    throw new Error('Specify the exact bundled revision to stage');
  }
  const pending = uiLanguages.filter(lang => lang !== 'en').map(language => {
    const values = JSON.parse(fs.readFileSync(new URL(`${language}.json`, dir)));
    const translations = values.map((value, i) => value ?? uiSource.texts[i]);
    const pack = { schemaVersion: 1, language, revision, translations };
    if (!completeUiPack(pack, language)) throw new Error(`Invalid bundle: ${language}`);
    return pack;
  });
  await cache.waitUntilReady();
  await Promise.all(Array.from({ length: 3 }, async () => {
    while (pending.length) {
      const stagedPack = pending.shift();
      const { language } = stagedPack;
      try {
        await buildUiPack(language, undefined, { stagedPack });
        const keys = uiPackKeys(language);
        const [file, manifest] = await Promise.all([readUiPackObject(keys.final), readUiPackObject(keys.manifest)]);
        if (!completeUiPack(file, language) || file.translations.some((value, i) => value !== stagedPack.translations[i]) ||
            manifest?.revision !== revision || manifest.language !== language || manifest.totalTexts !== uiSource.texts.length) {
          throw new Error('Stored bundle or manifest differs');
        }
        console.log(language, revision, 'verified');
      } catch (error) {
        process.exitCode = 1;
        console.error(language, error.message);
      }
    }
  }));
} finally {
  cache.disconnect();
}

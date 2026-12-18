import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

jest.mock('../../services/cacheService.js', () => ({
  cache: { get: jest.fn(async () => null), set: jest.fn(async () => {}) },
}));

test.each([false, true])('reads NKJV through both aliases with downloads enabled: %s', async allowDownload => {
  const previousPath = process.env.BIBLE_NKJV_XML_PATH;
  const previousIndex = process.env.BIBLE_INDEX_CACHE_DIR;
  const previousDownload = process.env.BIBLE_NKJV_ALLOW_DOWNLOAD;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nkjv-test-'));
  try {
    process.env.BIBLE_NKJV_XML_PATH = path.join(directory, 'edition.xml');
    process.env.BIBLE_NKJV_ALLOW_DOWNLOAD = String(allowDownload);
    process.env.BIBLE_INDEX_CACHE_DIR = path.join(directory, 'index');
    fs.writeFileSync(process.env.BIBLE_NKJV_XML_PATH, `
      <bible translation="NKJV Test Fixture">
        <testament name="Old"><book number="1"><chapter number="1">
          <verse number="1">Synthetic opening verse.</verse>
        </chapter></book></testament>
      </bible>
    `);
    let service;
    jest.isolateModules(() => { service = require('./service.js'); });

    expect(service.normalizeTranslationId('nkj')).toBe('NKJV');
    expect(await service.getVerse('NKJ', 'Genesis', 1, 1)).toMatchObject({ text: 'Synthetic opening verse.' });
    expect(await service.getVerses('NKJV', 'Genesis', 1)).toMatchObject({ chapterNumber: 1, verses: [{ verseNumber: 1, text: 'Synthetic opening verse.' }] });
    const offlineMode = allowDownload ? 'free' : 'unavailable';
    expect(service.getCatalog().find(entry => entry.id === 'NKJV')).toMatchObject({
      name: 'New King James Version (NKJV)', license: 'permission', redistributable: allowDownload, offlineMode,
    });
    const catalogEnglish = service.getCatalog().filter(entry => entry.language === 'en').map(entry => entry.id);
    expect(catalogEnglish.slice(0, 2)).toEqual(['Berean', 'NKJV']);
    const translations = await service.getAllTranslations();
    expect(translations.find(entry => entry.id === 'NKJV')).toBeDefined();
    expect(translations.filter(entry => entry.language === 'en').slice(0, 2).map(entry => entry.id))
      .toEqual(['Berean', 'NKJV']);
    expect(await service.getBibleMetadata('NKJ')).toMatchObject({ id: 'NKJV', bookCount: 1, offlineMode });
    if (allowDownload) {
      expect(service.getXmlFilePath('NKJ')).toBe(process.env.BIBLE_NKJV_XML_PATH);
      expect(service.getXmlFilePath('NKJV')).toBe(process.env.BIBLE_NKJV_XML_PATH);
    } else {
      expect(() => service.getXmlFilePath('NKJ')).toThrow('online reading only');
    }

    const overrides = new Map([['NKJV', !allowDownload], ['Berean', false]]);
    const updatedMode = allowDownload ? 'unavailable' : 'free';
    expect(service.getCatalog(overrides).find(entry => entry.id === 'NKJV')).toMatchObject({ offlineMode: updatedMode });
    expect((await service.getAllTranslations(overrides)).find(entry => entry.id === 'NKJV')).toMatchObject({ offlineMode: updatedMode });
    expect(await service.getBibleMetadata('NKJ', overrides)).toMatchObject({ offlineMode: updatedMode });
    expect(await service.getBibleMetadata('NKJ')).toMatchObject({ offlineMode });
    if (allowDownload) {
      expect(() => service.getXmlFilePath('NKJ', overrides)).toThrow('online reading only');
    } else {
      expect(service.getXmlFilePath('NKJ', overrides)).toBe(process.env.BIBLE_NKJV_XML_PATH);
    }
    expect(() => service.getXmlFilePath('BSB', overrides)).toThrow('online reading only');
    expect(await service.getVerse('BSB', 'Genesis', 1, 1)).toMatchObject({ verseNumber: 1 });
  } finally {
    if (previousPath === undefined) delete process.env.BIBLE_NKJV_XML_PATH;
    else process.env.BIBLE_NKJV_XML_PATH = previousPath;
    if (previousIndex === undefined) delete process.env.BIBLE_INDEX_CACHE_DIR;
    else process.env.BIBLE_INDEX_CACHE_DIR = previousIndex;
    if (previousDownload === undefined) delete process.env.BIBLE_NKJV_ALLOW_DOWNLOAD;
    else process.env.BIBLE_NKJV_ALLOW_DOWNLOAD = previousDownload;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

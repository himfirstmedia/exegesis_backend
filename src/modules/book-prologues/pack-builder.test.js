jest.mock('../../config/db.js', () => ({ prisma: { bookPrologue: { findMany: jest.fn() } } }));
jest.mock('../../services/cacheService.js', () => ({ cache: { acquireLock: jest.fn() } }));
jest.mock('../../services/objectStorage.js', () => ({ readHeadingPackObject: jest.fn(), writeHeadingPackObject: jest.fn() }));
jest.mock('../text-to-text-translation/service.js', () => ({ translateBatch: jest.fn() }));
import { prisma } from '../../config/db.js';
import { cache } from '../../services/cacheService.js';
import { readHeadingPackObject, writeHeadingPackObject } from '../../services/objectStorage.js';
import { makeOverviewSnapshot, overviewManifestKey, overviewPackKey, overviewBookKey, validTranslatedOverview, hashOverview, translatedOverviewFields, overviewFieldSignature } from './pack-data.js';
import { buildReaderPlan } from '../reader-stream/plan.js';
import { buildOverviewPack } from './pack-builder.js';

let objects;
const row = (bookName = 'Genesis', summary = 'The creation of the world.') => ({ bookName, summary, author: 'Moses',
  structure: [{ range: '1-2', title: 'Creation' }], applications: ['Trust God.'],
  keyScripture: [{ bookName: 'Genesis', chapter: 1, verse: 1, translation: 'KJV', reference: 'Genesis 1:1 (KJV)', text: 'In the beginning God created.' }],
  keyVerses: ['Genesis 1:1'], createdBy: 'private-user-id' });
const translate = jest.fn(async texts => texts.map(text => `traduit:${text}`));
beforeEach(() => {
  jest.clearAllMocks(); objects = new Map();
  prisma.bookPrologue.findMany.mockResolvedValue([row()]);
  cache.acquireLock.mockResolvedValue({ acquired: true, release: jest.fn() });
  readHeadingPackObject.mockImplementation(async key => objects.get(key) || null);
  writeHeadingPackObject.mockImplementation(async (key, data) => { objects.set(key, JSON.parse(JSON.stringify(data))); });
});
test('reads DB directly, omits private columns, translates quoted verse text while keeping citations, and publishes manifest last', async () => {
  const result = await buildOverviewPack('fr', { translate });
  const pack = objects.get(overviewPackKey(result.revision, 'fr'));
  expect(pack.books.Genesis.summary).toBe('traduit:The creation of the world.');
  // Quoted verse text is translated; the citation keeps its original edition.
  expect(pack.books.Genesis.keyScripture).toEqual([
    { ...row().keyScripture[0], text: 'traduit:In the beginning God created.' },
  ]);
  // Pure reference lists in Key Verses stay canonical in the source and never
  // reach a provider; the published pack localizes their book names.
  expect(pack.books.Genesis.keyVerses).toEqual(['Genèse 1:1']);
  expect(pack.books.Genesis.createdBy).toBeUndefined();
  expect(pack.missingBooks).toHaveLength(65);
  const sent = translate.mock.calls.flatMap(([texts]) => texts);
  expect(sent).toContain('In the beginning God created.');
  expect(sent).not.toContain('Genesis 1:1 (KJV)');
  expect(sent).not.toContain('Genesis 1:1');
  expect(writeHeadingPackObject.mock.calls.at(-1)[0]).toBe(overviewManifestKey('fr'));
  expect(cache.acquireLock.mock.calls[0][0]).toBe('book-overview-pack:fr');
});
test('translates chapter event details and keeps their ranges', async () => {
  prisma.bookPrologue.findMany.mockResolvedValue([{ ...row(), structure: [
    { range: '1–11', title: 'Beginnings', details: ['Creation', 'The Flood'] },
    { range: '', title: 'Overall progression', details: ['Creation to covenant'] },
  ] }]);
  const result = await buildOverviewPack('fr', { translate });
  const pack = objects.get(overviewPackKey(result.revision, 'fr'));
  expect(pack.books.Genesis.structure).toEqual([
    { range: '1–11', title: 'traduit:Beginnings', details: ['traduit:Creation', 'traduit:The Flood'] },
    { range: '', title: 'traduit:Overall progression', details: ['traduit:Creation to covenant'] },
  ]);
  expect(translate.mock.calls.flatMap(([texts]) => texts)).toEqual(expect.arrayContaining(['Creation', 'The Flood']));
});

test('English copies source without a provider and identical builds reuse immutable content', async () => {
  const first = await buildOverviewPack('en', { translate });
  expect(translate).not.toHaveBeenCalled();
  expect((await buildOverviewPack('en', { translate })).reused).toBe(true);
  expect(objects.get(overviewPackKey(first.revision, 'en')).books.Genesis.summary).toBe(row().summary);
});
test('publishes when valid person-name headings/genealogy are unchanged, without accepting prose echoes', async () => {
  prisma.bookPrologue.findMany.mockResolvedValue([{ ...row(), summary: 'Abraham → Isaac → Jacob → Joseph',
    keyPeople: ['Abraham and Sarah', 'Isaac and Rebekah', 'Jacob and Esau', 'Joseph'],
    structure: [{ range: '12-25', title: 'Abraham' }, { range: '26-27', title: 'Isaac' }, { range: '28-36', title: 'Jacob' }] }]);
  const names = jest.fn(async texts => texts.map(text => ['Abraham', 'Isaac', 'Jacob', 'Abraham → Isaac → Jacob → Joseph'].includes(text) ? text : `traduit:${text}`));
  const result = await buildOverviewPack('fr', { translate: names });
  const pack = objects.get(overviewPackKey(result.revision, 'fr'));
  expect(pack.books.Genesis.summary).toBe('Abraham → Isaac → Jacob → Joseph');
  expect(pack.books.Genesis.structure[0].title).toBe('Abraham');
  expect(result.bookCount).toBe(1);
});
test('new books change the revision but reuse completed unchanged-book translations', async () => {
  const first = await buildOverviewPack('fr', { translate });
  translate.mockClear();
  prisma.bookPrologue.findMany.mockResolvedValue([row(), row('Exodus', 'God delivers Israel.')]);
  const next = await buildOverviewPack('fr', { translate });
  expect(next.revision).not.toBe(first.revision);
  expect(next.bookCount).toBe(2);
  expect(translate.mock.calls.flatMap(([texts]) => texts)).not.toContain(row().summary);
});
test('failed translations save successful chunks without replacing the live manifest', async () => {
  const partial = jest.fn(async texts => texts.map(text => text.includes('creation of the world') ? '' : `traduit:${text}`));
  await expect(buildOverviewPack('fr', { translate: partial, retryDelayMs: 0 })).rejects.toThrow('Incomplete overview translation: Genesis');
  expect(writeHeadingPackObject.mock.calls.some(([key]) => key.endsWith('-partial.json'))).toBe(true);
  expect(objects.has(overviewManifestKey('fr'))).toBe(false);
  expect((await cache.acquireLock.mock.results[0].value).release).toHaveBeenCalled();
});
test('resumes existing checkpoints and preserves standalone citations and punctuation without provider calls', async () => {
  const summary = 'An introduction.\n\nJob 1:21 (BSB)\n\nThe LORD gave.\n\n:++++++++';
  prisma.bookPrologue.findMany.mockResolvedValue([row('Job', summary)]);
  const snapshot = makeOverviewSnapshot([row('Job', summary)]);
  const revision = snapshot.bookRevisions.Job;
  const plan = buildReaderPlan(snapshot.books.Job, translatedOverviewFields, [], { chunkCharacters: 1500 });
  objects.set(overviewBookKey(revision, 'es', true), {
    revision, language: 'es', fields: overviewFieldSignature(translatedOverviewFields),
    values: plan.jobs.map(({ text }) => {
      if (text === 'Job 1:21 (BSB)') return 'Job 1:22 (BSB)';
      if (text === ':++++++++' || text === 'The LORD gave.') return null;
      return `traduit:${text}`;
    }),
  });
  const translate = jest.fn().mockResolvedValue(['El SEÑOR dio.']);
  const result = await buildOverviewPack('es', { translate });
  expect(translate).toHaveBeenCalledTimes(1);
  expect(translate).toHaveBeenCalledWith(['The LORD gave.'], 'es');
  expect(objects.get(overviewPackKey(result.revision, 'es')).books.Job.summary)
    .toBe('traduit:An introduction.\n\nJob 1:21 (BSB)\n\nEl SEÑOR dio.\n\n:++++++++');
});
test('checkpoints successful batch items before recovery and uses the free-mode retry adapter only for failures', async () => {
  const primary = jest.fn(async texts => texts.map(text => text === row().summary ? '' : `traduit:${text}`));
  primary.retry = jest.fn(async texts => texts.map(text => `traduit:${text}`));
  const result = await buildOverviewPack('fr', { translate: primary, retryDelayMs: 0 });
  expect(primary.retry).toHaveBeenCalledWith([row().summary], 'fr');
  expect(writeHeadingPackObject.mock.invocationCallOrder[0]).toBeLessThan(primary.retry.mock.invocationCallOrder[0]);
  expect(objects.has(overviewManifestKey('fr'))).toBe(true);
  expect(result.bookCount).toBe(1);
});
test('uses the provider runtime fallback after the free retry adapter cannot translate an echoed heading', async () => {
  prisma.bookPrologue.findMany.mockResolvedValue([{ ...row(), keyTheme: 'Providence' }]);
  const primary = jest.fn(async texts => texts.map(text => text === 'Providence' ? 'Providence' : `traduit:${text}`));
  primary.retry = jest.fn(async texts => texts);
  primary.fallback = jest.fn(async texts => texts.map(text => text === 'Providence' ? 'Maongozi' : `fallback:${text}`));
  const result = await buildOverviewPack('sw', { translate: primary, retryDelayMs: 0 });
  expect(primary.fallback).toHaveBeenCalledWith(['Providence'], 'sw');
  expect(objects.get(overviewPackKey(result.revision, 'sw')).books.Genesis.keyTheme).toBe('Maongozi');
  expect(objects.has(overviewManifestKey('sw'))).toBe(true);
});
test('a persistently failing book does not prevent caching later books, but no incomplete language manifest is published', async () => {
  prisma.bookPrologue.findMany.mockResolvedValue([row(), row('Exodus', 'God delivers Israel.')]);
  const translate = jest.fn(async texts => texts.map(text => text === row().summary ? '' : `traduit:${text}`));
  await expect(buildOverviewPack('fr', { translate, retryDelayMs: 0 })).rejects.toThrow('Incomplete overview translation: Genesis');
  expect([...objects.values()].some(value => value.complete === true && value.data?.bookName === 'Exodus')).toBe(true);
  expect(objects.has(overviewManifestKey('fr'))).toBe(false);
});
test('an outage cooldown stops the language after its checkpoint instead of hammering later books', async () => {
  prisma.bookPrologue.findMany.mockResolvedValue([row(), row('Exodus', 'God delivers Israel.')]);
  const primary = jest.fn(async texts => texts.map(text => text === row().summary ? '' : `traduit:${text}`));
  primary.retry = jest.fn().mockRejectedValue(Object.assign(new Error('cooldown'), { code: 'FREE_PROVIDER_COOLDOWN', providerReason: 'HTTP_429' }));
  await expect(buildOverviewPack('fr', { translate: primary, retryDelayMs: 0 })).rejects.toMatchObject({ code: 'FREE_PROVIDER_COOLDOWN' });
  expect(primary.retry).toHaveBeenCalledTimes(1);
  expect(primary).toHaveBeenCalledTimes(1);
  expect([...objects.keys()].some(key => key.endsWith('-partial.json'))).toBe(true);
  expect(objects.has(overviewManifestKey('fr'))).toBe(false);
  expect((await cache.acquireLock.mock.results[0].value).release).toHaveBeenCalled();
});
test('a DB edit during translation never publishes the obsolete snapshot manifest', async () => {
  const snapshot = makeOverviewSnapshot([row()]);
  prisma.bookPrologue.findMany.mockResolvedValue([row('Genesis', 'Edited source.')]);
  await expect(buildOverviewPack('fr', { snapshot, translate })).rejects.toThrow('Prologues changed');
  expect(objects.has(overviewManifestKey('fr'))).toBe(false);
});
test('deletions, including the last book, publish explicit missing-source lists', async () => {
  await buildOverviewPack('en');
  prisma.bookPrologue.findMany.mockResolvedValue([]);
  const result = await buildOverviewPack('en');
  expect(result.bookCount).toBe(0);
  expect(result.missingBooks).toHaveLength(66);
});
test('storage failure never advertises a partial pack and cancellation releases owned locks', async () => {
  writeHeadingPackObject.mockRejectedValueOnce(new Error('storage failed'));
  await expect(buildOverviewPack('en')).rejects.toThrow('storage failed');
  expect(objects.has(overviewManifestKey('en'))).toBe(false);
  const controller = new AbortController(); controller.abort();
  await expect(buildOverviewPack('fr', { signal: controller.signal, translate })).rejects.toThrow('interrupted');
  expect((await cache.acquireLock.mock.results[1].value).release).toHaveBeenCalled();
});
test('source revisions ignore private/admin-only changes but include edits and removals', () => {
  const first = makeOverviewSnapshot([row()]);
  expect(makeOverviewSnapshot([{ ...row(), createdBy: 'different', updatedOn: new Date() }]).revision).toBe(first.revision);
  expect(makeOverviewSnapshot([row('Genesis', 'Changed')]).revision).not.toBe(first.revision);
  expect(makeOverviewSnapshot([]).revision).not.toBe(first.revision);
});
test('a translated overview is valid while quoted text may change but citations stay canonical', () => {
  const source = makeOverviewSnapshot([row()]).books.Genesis;
  const translated = { ...source, keyScripture: source.keyScripture.map(item => ({ ...item, text: 'Traduit' })) };
  expect(validTranslatedOverview(translated, source)).toBe(true);
  const altered = { ...source, keyScripture: source.keyScripture.map(item => ({ ...item, reference: 'Genèse 1:1' })) };
  expect(validTranslatedOverview(altered, source)).toBe(false);
  expect(validTranslatedOverview({ ...source, keyVerses: ['Genèse 1:1'] }, source)).toBe(true);
});
test('a field-set change tops up only the new fields and reuses already-translated prose', async () => {
  const snapshot = makeOverviewSnapshot([row()]);
  const bookRevision = snapshot.bookRevisions.Genesis;
  // A pack written before keyScripture/keyVerses were translated: prose already
  // translated, but Scripture still in the source language (no `fields` marker).
  objects.set(overviewBookKey(bookRevision, 'fr'), { complete: true, revision: bookRevision, language: 'fr',
    data: { ...snapshot.books.Genesis, summary: 'Résumé traduit' } });
  const result = await buildOverviewPack('fr', { snapshot, translate });
  const pack = objects.get(overviewPackKey(result.revision, 'fr'));
  expect(pack.books.Genesis.summary).toBe('Résumé traduit');
  expect(pack.books.Genesis.keyScripture[0].text).toBe('traduit:In the beginning God created.');
  const sent = translate.mock.calls.flatMap(([texts]) => texts);
  // Only the newly added fields were sent to the provider.
  expect(sent).not.toContain('The creation of the world.');
  expect(sent).not.toContain('Résumé traduit');
  expect(sent).toContain('In the beginning God created.');
});
test('localizes saved translations on reuse, including mid-sentence names and key verses', async () => {
  const snapshot = makeOverviewSnapshot([row()]);
  const revision = snapshot.bookRevisions.Genesis;
  objects.set(overviewBookKey(revision, 'ko'), {
    complete: true, revision, language: 'ko', fields: translatedOverviewFields,
    data: { ...snapshot.books.Genesis, summary: '모세는 Genesis의 저자입니다.', keyVerses: ['Genesis 1:1'] },
  });
  const provider = jest.fn().mockResolvedValue([]);
  const result = await buildOverviewPack('ko', { snapshot, translate: provider });
  const book = objects.get(overviewPackKey(result.revision, 'ko')).books.Genesis;
  expect(provider).not.toHaveBeenCalled();
  expect(book.summary).toBe('모세는 창세기의 저자입니다.');
  expect(book.keyVerses).toEqual(['창세기 1:1']);
  // Citations remain the stored original edition.
  expect(book.keyScripture[0].reference).toBe('Genesis 1:1 (KJV)');
});
test('an unchanged field set reuses the saved pack without translating again', async () => {
  const snapshot = makeOverviewSnapshot([row()]);
  await buildOverviewPack('fr', { snapshot, translate });
  translate.mockClear();
  const result = await buildOverviewPack('fr', { snapshot, translate });
  expect(translate).not.toHaveBeenCalled();
  expect(objects.get(overviewPackKey(result.revision, 'fr')).books.Genesis.keyScripture[0].text)
    .toBe('traduit:In the beginning God created.');
});
test('title backfill reuses exact pre-title source translations and translates only the title', async () => {
  const updated = { ...row(), title: 'The promise of renewal' };
  prisma.bookPrologue.findMany.mockResolvedValue([updated]);
  const snapshot = makeOverviewSnapshot([updated]);
  const { title, ...oldSource } = snapshot.books.Genesis;
  const oldRevision = hashOverview(['overview-v1', oldSource]).slice(0, 12);
  objects.set(overviewBookKey(oldRevision, 'fr'), { complete: true, revision: oldRevision, language: 'fr',
    fields: translatedOverviewFields.filter(field => field !== 'title'), data: { ...oldSource, summary: 'Résumé conservé' } });
  const result = await buildOverviewPack('fr', { translate });
  const book = objects.get(overviewPackKey(result.revision, 'fr')).books.Genesis;
  expect(book.summary).toBe('Résumé conservé');
  expect(book.title).toBe(`traduit:${title}`);
  expect(translate.mock.calls.flatMap(([texts]) => texts)).toEqual([title]);
});
test('a changed narrative is not reused from an unrelated pre-title cache', async () => {
  const source = makeOverviewSnapshot([row()]).books.Genesis;
  const { title: _title, ...oldSource } = source;
  const oldRevision = hashOverview(['overview-v1', oldSource]).slice(0, 12);
  objects.set(overviewBookKey(oldRevision, 'fr'), { complete: true, revision: oldRevision, language: 'fr', fields: translatedOverviewFields,
    data: { ...oldSource, summary: 'Unrelated cached text' } });
  prisma.bookPrologue.findMany.mockResolvedValue([{ ...row(), title: 'New heading', summary: 'Changed source text.' }]);
  await buildOverviewPack('fr', { translate });
  expect(translate.mock.calls.flatMap(([texts]) => texts)).toContain('Changed source text.');
});
test('a seeded title reuses the translated theme and localized book name with no provider calls', async () => {
  const updated = { ...row(), keyTheme: 'Creation and covenant', title: 'Genesis: Creation and covenant' };
  prisma.bookPrologue.findMany.mockResolvedValue([updated]);
  const source = makeOverviewSnapshot([updated]).books.Genesis;
  const { title: _title, ...oldSource } = source;
  const oldRevision = hashOverview(['overview-v1', oldSource]).slice(0, 12);
  objects.set(overviewBookKey(oldRevision, 'fr'), { complete: true, revision: oldRevision, language: 'fr',
    fields: translatedOverviewFields.filter(field => field !== 'title'), data: { ...oldSource, keyTheme: 'Création et alliance' } });
  const result = await buildOverviewPack('fr', { translate });
  expect(translate).not.toHaveBeenCalled();
  expect(objects.get(overviewPackKey(result.revision, 'fr')).books.Genesis.title).toBe('Genèse: Création et alliance');
});

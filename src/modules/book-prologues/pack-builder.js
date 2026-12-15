import { cache } from '../../services/cacheService.js';
import { readHeadingPackObject, writeHeadingPackObject } from '../../services/objectStorage.js';
import { buildReaderPlan } from '../reader-stream/plan.js';
import { translateBatch } from '../text-to-text-translation/service.js';
import { protectUiText, abortable } from '../text-to-text-translation/ui-pack-translation.js';
import { recoverOverviewTranslation } from './pack-recovery.js';
import { isLiteralOverviewChunk, overviewTranslationIssue } from './pack-translation.js';
import { localizeBookNames } from '../../utils/localizedBookNames.js';
import { defaultOverviewTitle } from './titles.js';
import { overviewLanguages, overviewPackKey, overviewManifestKey, overviewBookKey,
  translatedOverviewFields, legacyTranslatedFields, overviewFieldSignature,
  readOverviewSnapshot, completeOverviewPack, hashOverview, validTranslatedOverview } from './pack-data.js';

export function overviewFailureReason(error) {
  if (error?.code === 'FREE_PROVIDER_COOLDOWN') return 'PROVIDER_COOLDOWN';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (message.startsWith('Incomplete overview translation')) return 'INCOMPLETE_TRANSLATION';
  if (message.startsWith('Prologues changed')) return 'SOURCE_CHANGED';
  if (message.startsWith('Another overview publisher')) return 'PUBLISHER_BUSY';
  if (message.includes('lease lost')) return 'LEASE_LOST';
  if (message.includes('interrupted')) return 'INTERRUPTED';
  return 'PROVIDER_OR_STORAGE_ERROR';
}

// Saved per-book translations are reused across pack revisions. Run the same
// post-translation book-name normalization over them so an older checkpoint
// cannot keep publishing English references inside otherwise Korean prose.
const OVERVIEW_PROSE_FIELDS = ['title', 'author', 'authorDetail', 'audience',
  'dateWritten', 'locationWritten', 'purpose', 'keyTheme', 'summary', 'background',
  'lessons', 'christConnection'];
const OVERVIEW_LIST_FIELDS = ['applications', 'mainThemes', 'keyPeople', 'keyVerses'];

const localizeOverviewBook = (book, language) => {
  if (!book || language === 'en') return book;
  const next = { ...book };
  for (const field of OVERVIEW_PROSE_FIELDS) {
    if (typeof next[field] === 'string') next[field] = localizeBookNames(next[field], language);
  }
  for (const field of OVERVIEW_LIST_FIELDS) {
    if (Array.isArray(next[field])) {
      next[field] = next[field].map(value =>
        typeof value === 'string' ? localizeBookNames(value, language) : value,
      );
    }
  }
  if (Array.isArray(next.structure)) {
    next.structure = next.structure.map(item => item && typeof item === 'object' ? {
      ...item,
      ...(typeof item.range === 'string' && { range: localizeBookNames(item.range, language) }),
      ...(typeof item.title === 'string' && { title: localizeBookNames(item.title, language) }),
      ...(Array.isArray(item.details) && {
        details: item.details.map(detail => typeof detail === 'string' ? localizeBookNames(detail, language) : detail),
      }),
    } : item);
  }
  if (Array.isArray(next.keyScripture)) {
    next.keyScripture = next.keyScripture.map(item => item && typeof item === 'object' && typeof item.text === 'string'
      ? { ...item, text: localizeBookNames(item.text, language) }
      : item);
  }
  return next;
};

export async function buildOverviewPack(language, options = {}) {
  if (!overviewLanguages.includes(language)) throw new Error('Unsupported overview language');
  const snapshot = options.snapshot || await readOverviewSnapshot();
  // Global per-language lock, not per revision: stale builds cannot race newer publishers.
  const lock = await cache.acquireLock(`book-overview-pack:${language}`, 120);
  if (!lock.acquired) throw new Error('Another overview publisher owns this language');
  let owned = true;
  const heartbeat = lock.renew ? setInterval(() => {
    lock.renew().then(ok => { if (!ok) owned = false; }).catch(() => { owned = false; });
  }, 30000) : null;
  heartbeat?.unref();
  const check = () => {
    if (!owned) throw new Error('Overview publisher lease lost');
    if (options.signal?.aborted) throw new Error('Overview build interrupted; checkpoints retained');
  };
  const provider = options.translate?.forBuild ? options.translate.forBuild({ signal: options.signal }) : options.translate;
  const rawTranslate = provider || (async (texts, target) => {
    const result = await translateBatch({ q: texts, source: 'en', target, format: 'text' });
    return result.translations.map(item => item?.translatedText);
  });
  const translate = (texts, target) => { check(); return abortable(rawTranslate(texts, target), options.signal); };
  const retryTranslate = options.retryTranslate || provider?.retry || provider || (async (texts, target) => {
    const result = await translateBatch({ q: texts, source: 'en', target, format: 'text', requireChanged: true });
    return result.translations.map(item => item?.translatedText);
  });
  const fallbackTranslate = options.fallbackTranslate || provider?.fallback;
  try {
    check();
    const key = overviewPackKey(snapshot.revision, language);
    let pack = await readHeadingPackObject(key);
    const reused = completeOverviewPack(pack, snapshot, language);
    if (!reused) {
      const books = {};
      const incompleteBooks = [];
      for (const [bookName, source] of Object.entries(snapshot.books)) {
        check();
        const bookRevision = snapshot.bookRevisions[bookName];
        const bookKey = overviewBookKey(bookRevision, language);
        let saved = language === 'en' ? null : await readHeadingPackObject(bookKey);
        if (!saved && language !== 'en') {
          // A title backfill changes the source hash. Reuse pre-title translations
          // only at a key derived from the exact same remaining source fields.
          const { title: _title, ...withoutTitle } = source;
          const oldRevision = hashOverview(['overview-v1', withoutTitle]).slice(0, 12);
          const old = await readHeadingPackObject(overviewBookKey(oldRevision, language));
          if (old?.complete === true && old.revision === oldRevision && old.language === language && validTranslatedOverview(old.data, withoutTitle)) {
            saved = { ...old, revision: bookRevision, data: { ...old.data, title: source.title },
              carried: true, fields: (Array.isArray(old.fields) ? old.fields : legacyTranslatedFields).filter(field => field !== 'title') };
            // Seeded titles are exactly book name + existing key theme. Compose
            // them from that already-translated metadata, not another provider
            // request. Authored/custom titles still use normal translation.
            if (source.keyTheme?.trim() && source.title === defaultOverviewTitle(source) && saved.fields.includes('keyTheme') && old.data.keyTheme?.trim()) {
              saved.data.title = `${localizeBookNames(source.bookName, language)}: ${old.data.keyTheme}`;
              saved.fields.push('title');
            }
          }
        }
        // Trust a saved translation only when it came from this exact source and
        // still has the right shape. A pack written before the `fields` marker
        // is assumed to cover the legacy field set, so a field-set change (such
        // as adding keyScripture/keyVerses) tops up only the new fields instead
        // of re-translating the whole book.
        const trusted = saved?.complete === true && saved.revision === bookRevision && saved.language === language &&
          validTranslatedOverview(saved.data, source) ? saved : null;
        const savedFields = trusted ? (Array.isArray(trusted.fields) ? trusted.fields : legacyTranslatedFields) : [];
        const missingFields = translatedOverviewFields.filter(field => !savedFields.includes(field));
        if (language === 'en') {
          books[bookName] = source;
        } else if (trusted && !missingFields.length) {
          books[bookName] = localizeOverviewBook(trusted.data, language);
          if (trusted.carried) await writeHeadingPackObject(bookKey, { complete: true, revision: bookRevision, language,
            fields: translatedOverviewFields, data: books[bookName] }, { compress: true });
        } else {
          const plan = buildReaderPlan(source, missingFields, [], { chunkCharacters: 1500 });
          const signature = overviewFieldSignature(missingFields);
          const partialKey = overviewBookKey(bookRevision, language, true);
          const partial = await readHeadingPackObject(partialKey);
          const values = partial?.revision === bookRevision && partial.language === language &&
            partial.fields === signature && Array.isArray(partial.values) ? [...partial.values] : [];
          const rejections = new Map();
          // Fill literals in place to keep existing checkpoint indexes stable.
          const literals = plan.jobs.map(job => isLiteralOverviewChunk(job.text));
          literals.forEach((literal, index) => {
            if (literal) values[index] = plan.jobs[index].text;
          });
          const valid = (index, value) => literals[index] ||
            overviewTranslationIssue(plan.jobs[index], value, source, language) === null;
          for (let start = 0; start < plan.jobs.length;) {
            check();
            const indexes = []; let characters = 0;
            while (start < plan.jobs.length && indexes.length < 20) {
              if (valid(start, values[start])) { start++; continue; }
              const job = plan.jobs[start];
              if (indexes.length && characters + job.text.length > 10000) break;
              indexes.push(start++); characters += job.text.length;
            }
            if (!indexes.length) continue;
            const texts = indexes.map(index => plan.jobs[index].text);
            const protectedTexts = texts.map(protectUiText);
            const results = await translate(protectedTexts.map(item => item.text), language);
            for (let i = 0; i < indexes.length; i++) {
              const value = localizeBookNames(protectedTexts[i].restore(results?.[i]), language);
              if (valid(indexes[i], value)) values[indexes[i]] = value;
              else rejections.set(indexes[i], overviewTranslationIssue(plan.jobs[indexes[i]], value, source, language));
            }
            check();
            await writeHeadingPackObject(partialKey, { revision: bookRevision, language, fields: signature, values });
            options.onProgress?.({ language, bookName, completed: plan.jobs.filter((_job, index) => valid(index, values[index])).length, total: plan.jobs.length });
          }
          for (let index = 0; index < plan.jobs.length; index++) {
            if (valid(index, values[index])) continue;
            const job = plan.jobs[index];
            const detail = { language, bookName, index, field: job.field, key: job.key };
            const value = await recoverOverviewTranslation(job, source, language, retryTranslate, {
              check, signal: options.signal, retryDelayMs: options.retryDelayMs,
              fallback: fallbackTranslate,
              reason: rejections.get(index) || overviewTranslationIssue(job, values[index], source, language),
              onRetry: retry => options.onRetry?.({ ...detail, ...retry }),
              onFailure: failure => rejections.set(index, failure.reason),
            });
            check();
            if (valid(index, value)) {
              values[index] = value;
              await writeHeadingPackObject(partialKey, { revision: bookRevision, language, fields: signature, values });
              options.onProgress?.({ language, bookName, completed: plan.jobs.filter((_job, i) => valid(i, values[i])).length, total: plan.jobs.length });
            } else options.onWarning?.({ ...detail, reason: rejections.get(index) || overviewTranslationIssue(job, value, source, language) });
          }
          if (plan.jobs.some((_job, index) => !valid(index, values[index]))) {
            incompleteBooks.push(bookName);
            continue; // Finish/cache other books instead of failing at a new book on every rerun.
          }
          const translated = plan.render(values);
          books[bookName] = localizeOverviewBook(
            trusted ? { ...trusted.data, ...translated } : { ...source, ...translated },
            language,
          );
          await writeHeadingPackObject(bookKey, { complete: true, revision: bookRevision, language,
            fields: translatedOverviewFields, data: books[bookName] }, { compress: true });
        }
      }
      if (incompleteBooks.length) throw new Error(`Incomplete overview translation: ${incompleteBooks.join(', ')} (${language}); checkpoints retained`);
      pack = { schemaVersion: 1, complete: true, revision: snapshot.revision, language,
        bookRevisions: snapshot.bookRevisions, missingBooks: snapshot.missingBooks, books, scripturePolicy: 'original-edition' };
      if (!completeOverviewPack(pack, snapshot, language)) throw new Error('Invalid overview pack');
      check();
      await writeHeadingPackObject(key, pack, { compress: true, cacheControl: 'public, max-age=31536000, immutable' });
    }
    // DB is the durable pending-work record. Never advertise an already-obsolete snapshot.
    check();
    if ((await readOverviewSnapshot()).revision !== snapshot.revision) throw new Error('Prologues changed during build; latest source will be retried');
    const manifest = { schemaVersion: 1, language, revision: snapshot.revision,
      bookCount: Object.keys(pack.books).length, missingBooks: pack.missingBooks,
      sha256: hashOverview(pack), bytes: Buffer.byteLength(JSON.stringify(pack)) };
    if (lock.renew && !(await lock.renew())) throw new Error('Overview publisher lease lost');
    check();
    await writeHeadingPackObject(overviewManifestKey(language), manifest, { cacheControl: 'no-store' });
    return { ...manifest, reused };
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    await lock.release();
  }
}

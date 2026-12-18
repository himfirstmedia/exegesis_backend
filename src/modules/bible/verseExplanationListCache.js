import { createHash, randomUUID } from 'node:crypto';
import { cache } from '../../services/cacheService.js';
import { markCacheResult, timeDependency } from '../../services/requestTiming.js';

const namespace = 'verse-explanation-lists';
const revisionKey = 'revision';
const ttlSeconds = 60;
const maxLocalPages = 100;
const pages = new Map();
const pending = new Map();
let offlineRevision = randomUUID();

export async function invalidateVerseExplanationLists() {
  offlineRevision = randomUUID();
  pages.clear();
  await cache.set(namespace, revisionKey, offlineRevision, 86400);
}

export async function cachedVerseExplanationList(options, load) {
  const redis = cache.isReady?.();
  const revision = redis ? (await timeDependency('redis', () => cache.get(namespace, revisionKey))) ?? 'initial' : offlineRevision;
  const result = await readCachedPage(options, load, revision, redis);
  // Stamp cached responses so clients can detect an import or edit between
  // offset-page requests or while a translated preview is warming.
  return result.status === 200 && options.listPreview
    ? { ...result, data: { ...result.data, listRevision: revision } }
    : result;
}

async function readCachedPage(options, load, revision, redis) {
  const localRevision = offlineRevision;
  const digest = createHash('sha256').update(JSON.stringify(options)).digest('hex');
  const key = `v1:${revision}:${digest}`;
  const hit = pages.get(key);
  if (hit?.expiresAt > Date.now()) {
    markCacheResult('memory');
    return hit.value;
  }
  if (pending.has(key)) {
    markCacheResult('coalesced');
    return pending.get(key);
  }

  // Free text is cached only in bounded process memory, not as unbounded Redis keys.
  const sharePage = redis && !options.search && !options.creatorName && !options.cursor;
  const task = (async () => {
    const shared = sharePage ? await timeDependency('redis', () => cache.get(namespace, key)) : null;
    if (shared) {
      markCacheResult('redis');
      return shared;
    }
    markCacheResult('miss');
    const result = await load(options);
    if (result.status !== 200 || result.data?.previewPending || offlineRevision !== localRevision) return result;
    pages.delete(key);
    pages.set(key, { value: result, expiresAt: Date.now() + ttlSeconds * 1000 });
    if (pages.size > maxLocalPages) pages.delete(pages.keys().next().value);
    if (sharePage) await timeDependency('redis', () => cache.set(namespace, key, result, ttlSeconds));
    return result;
  })();
  pending.set(key, task);
  try {
    return await task;
  } finally {
    pending.delete(key);
  }
}

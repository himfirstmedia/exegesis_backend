import { setTimeout as delay } from 'node:timers/promises';
import { cache } from '../../services/cacheService.js';

// Server-only. Never derive an upstream Bible ID from a reader request.
const editions = new Map([
  ['NASB1995', { bibleId: 'b8ee27bcd1cae43a-01', name: 'New American Standard Bible 1995', year: '1995' }],
  ['NLT', { bibleId: 'd6e14a625393b4da-01', name: 'New Living Translation' }],
  ['AMP', { bibleId: 'a81b73293d3080c9-01', name: 'Amplified Bible' }],
]);
const namespace = 'api-bible:chapter:v1';
// API.Bible requires refreshing cached content at least every 30 days.
const maxAgeSeconds = 30 * 86400;

export const isApiBible = id => editions.has(id);

// Starter preview is limited to the local development clients (including adb reverse).
export function canPreview(req) {
  return process.env.NODE_ENV !== 'production' && process.env.API_BIBLE_LOCAL_PREVIEW === 'true' &&
    Boolean(process.env.API_BIBLE_API_KEY) && Date.parse(process.env.API_BIBLE_RESET_AT) > Date.now() &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req?.socket?.remoteAddress) &&
    !req.headers['x-forwarded-for'];
}

export function apiBibleCatalog(req) {
  if (!canPreview(req)) return [];
  return Array.from(editions, ([id, { name, year }]) => ({
    id, name: `${name} (${id})`, abbreviation: id, shortName: id, year: year ?? null,
    language: 'en', languageName: 'English', fileId: `api-bible-${id}`, fileName: '', fileSize: 0,
    license: 'permission', source: 'API.Bible', link: 'https://api.bible',
    attribution: 'API.Bible · Online only', readingMode: 'online_only',
    redistributable: false, offlineMode: 'unavailable', isFree: false, requiresSubscription: true,
  }));
}

const bookCodes = `GEN EXO LEV NUM DEU JOS JDG RUT 1SA 2SA 1KI 2KI 1CH 2CH EZR NEH EST JOB PSA PRO ECC SNG ISA JER LAM EZK DAN HOS JOL AMO OBA JON MIC NAM HAB ZEP HAG ZEC MAL
MAT MRK LUK JHN ACT ROM 1CO 2CO GAL EPH PHP COL 1TH 2TH 1TI 2TI TIT PHM HEB JAS 1PE 2PE 1JN 2JN 3JN JUD REV`.split(/\s+/);

// Only verse-tagged text is Scripture. Skip verse labels, section titles and notes.
export function parseApiBibleVerses({ id, content }) {
  const rows = new Map();
  function visit(nodes) {
    for (const node of nodes) {
      if (node.name === 'verse' || node.name === 'note') continue;
      if (Array.isArray(node.items)) {
        visit(node.items);
        continue;
      }
      const ref = node.attrs?.verseId;
      if (typeof node.text !== 'string' || !ref?.startsWith(`${id}.`)) continue;
      const match = /^(\d+)(?:-(\d+))?$/.exec(ref.slice(id.length + 1));
      if (!match) throw new Error('Unsupported API.Bible verse reference');
      const verseNumber = Number(match[1]);
      if (!verseNumber) continue;
      const row = rows.get(verseNumber) || { verseNumber, text: '' };
      if (match[2]) row.endVerse = Number(match[2]);
      row.text += node.text;
      rows.set(verseNumber, row);
    }
  }
  for (const block of content) {
    visit([block]);
    const last = Array.from(rows.values()).at(-1);
    if (last && !/\s$/.test(last.text)) last.text += ' ';
  }
  const verses = Array.from(rows.values(), row => ({ ...row, text: row.text.trim() }))
    .filter(row => row.text);
  if (!verses.length) throw new Error('Empty API.Bible chapter');
  return verses;
}

let previewReader;
export async function readApiBibleChapter(req, edition, book, chapterNumber) {
  if (!canPreview(req)) throw new Error('API.Bible access denied');
  const expiresAt = Date.parse(process.env.API_BIBLE_RESET_AT);
  previewReader ??= createApiBibleReader({
    budget: { appId: 'exegesis-preview', remaining: 4500, resetAt: expiresAt },
    authorize: (request, id) => canPreview(request) && {
      bibleId: editions.get(id).bibleId, scope: 'exegesis-preview-v1',
      expiresAt, cacheSeconds: maxAgeSeconds,
    },
  });
  const chapterId = `${bookCodes[book.bookNumber - 1]}.${chapterNumber}`;
  const { data, fumsToken } = await previewReader(req, edition, chapterId);
  return {
    bookNumber: book.bookNumber, bookName: book.bookName, chapterNumber,
    verses: parseApiBibleVerses(data), copyright: data.copyright, fumsToken,
  };
}

function validChapter(data, bibleId, chapterId) {
  return data?.bibleId === bibleId && data.id === chapterId &&
    Array.isArray(data.content) && data.content.length > 0 &&
    typeof data.copyright === 'string' && data.copyright.trim().length > 0;
}

// Instantiate once per API.Bible application. authorize must check current rights
// for each reader, even on cache hits. No grant or budget policy => no traffic.
export function createApiBibleReader({
  apiKey = process.env.API_BIBLE_API_KEY,
  authorize,
  budget,
  store = cache,
  request = globalThis.fetch,
} = {}) {
  const pending = new Map();

  async function load(key, grant, chapterId, ttl) {
    const { bibleId } = grant;
    const read = async () => {
      const entry = await store.get(namespace, key);
      const age = Date.now() - entry?.fetchedAt;
      return age >= 0 && age < ttl * 1000 && validChapter(entry.data, bibleId, chapterId)
        ? entry : null;
    };
    const hit = await read();
    if (hit) return hit;

    // Avoid exhausting the provider allowance when Redis is unavailable.
    const lock = await store.acquireLock(`${namespace}:${key}`, 15);
    if (lock.degraded) throw new Error('API.Bible cache unavailable');
    if (!lock.acquired) {
      for (let i = 0; i < 16; i++) {
        await delay(250);
        const filled = await read();
        if (filled) return filled;
      }
      throw new Error('API.Bible chapter busy');
    }
    try {
      const filled = await read();
      if (filled) return filled;
      if (!await store.reserveQuota(`api-bible:${budget.appId}`, budget.remaining, budget.resetAt)) {
        throw new Error('API.Bible quota unavailable');
      }
      const url = `https://rest.api.bible/v1/bibles/${bibleId}/chapters/${chapterId}?content-type=json`;
      const response = await request(url, {
        headers: { 'api-key': apiKey },
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`API.Bible HTTP ${response.status}`);
      const { data, meta } = await response.json();
      if (!validChapter(data, bibleId, chapterId)) throw new Error('Invalid API.Bible chapter');
      const entry = { data, fetchedAt: Date.now(), fumsToken: meta?.fumsToken };
      const remaining = Math.floor((grant.expiresAt - Date.now()) / 1000);
      if (remaining <= 0) throw new Error('API.Bible grant expired');
      await store.set(namespace, key, entry, Math.min(ttl, remaining));
      return entry;
    } finally {
      await lock.release();
    }
  }

  return async function readChapter(context, edition, chapterId) {
    if (!apiKey || !authorize || !budget?.appId || !editions.has(edition) ||
        typeof chapterId !== 'string' || !/^[A-Z0-9]{3}\.[1-9]\d{0,2}$/.test(chapterId)) {
      throw new Error('API.Bible unavailable');
    }
    const grant = await authorize(context, edition, chapterId);
    if (!grant || typeof grant.bibleId !== 'string' || !/^[\w-]+$/.test(grant.bibleId) ||
        typeof grant.scope !== 'string' || !/^[\w-]+$/.test(grant.scope) ||
        !Number.isFinite(grant.expiresAt) || grant.expiresAt <= Date.now() ||
        !Number.isSafeInteger(grant.cacheSeconds) || grant.cacheSeconds < 1) {
      throw new Error('API.Bible access denied');
    }
    const ttl = Math.min(maxAgeSeconds, grant.cacheSeconds);
    const key = `${grant.scope}:${edition}:${grant.bibleId}:${chapterId}:${ttl}`;
    if (!pending.has(key)) {
      pending.set(key, load(key, grant, chapterId, ttl).finally(() => pending.delete(key)));
    }
    const entry = await pending.get(key);
    if (Date.now() >= grant.expiresAt) throw new Error('API.Bible grant expired');
    return entry;
  };
}

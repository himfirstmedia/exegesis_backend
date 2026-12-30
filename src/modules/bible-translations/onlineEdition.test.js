import { onlineEdition, listCatalog } from './controller.js';
import { cache } from '../../services/cacheService.js';

jest.mock('../../utils/translator.js', () => ({}));
jest.mock('../../config/db.js', () => ({}));
jest.mock('./translation.js', () => ({}));
jest.mock('./download-settings.js', () => ({ readBibleDownloadSettings: async () => new Map() }));

const request = (operation, body, translationId = 'NLT') => ({
  socket: { remoteAddress: '127.0.0.1' }, headers: {}, method: 'POST',
  params: { translationId, operation }, body,
});
const response = () => ({
  setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn(value => value),
});
const original = process.env;
beforeEach(() => {
  process.env = { ...original, API_BIBLE_API_KEY: 'fixture', API_BIBLE_LOCAL_PREVIEW: 'true',
    API_BIBLE_RESET_AT: new Date(Date.now() + 86400000).toISOString() };
});
afterEach(() => {
  process.env = original;
  jest.restoreAllMocks();
});

test('one upstream chapter serves individual verses, chapter and one-chapter batch', async () => {
  const entries = new Map();
  jest.spyOn(cache, 'get').mockImplementation(async (ns, key) => entries.get(`${ns}:${key}`));
  jest.spyOn(cache, 'set').mockImplementation(async (ns, key, value) => entries.set(`${ns}:${key}`, value));
  jest.spyOn(cache, 'acquireLock').mockResolvedValue({ acquired: true, release: jest.fn() });
  jest.spyOn(cache, 'reserveQuota').mockResolvedValue(true);
  const text = (num, value) => ({ type: 'text', attrs: { verseId: `JHN.3.${num}` }, text: value });
  const upstream = jest.spyOn(global, 'fetch').mockResolvedValue({
    ok: true, json: async () => ({ data: {
      id: 'JHN.3', bibleId: 'd6e14a625393b4da-01', copyright: 'Fixture',
      content: [{ name: 'para', items: [
        { name: 'verse', items: [text(16, '16')] }, text(16, 'First '),
        { name: 'char', items: [text(16, 'part.')] },
        { name: 'note', items: [text(16, 'Footnote')] }, text(17, 'Second.'),
      ] }],
    } }),
  });
  const body = { bookName: 'John', chapter: 3, chapters: [3], verseNumber: 16 };
  const read = (op, extra) => onlineEdition(request(op, { ...body, ...extra }), response());
  expect((await read('verse')).data).toMatchObject({ verseNumber: 16, text: 'First part.' });
  expect((await read('verse', { verseNumber: 17 })).data.text).toBe('Second.');
  expect((await read('verses')).data.verses).toEqual((await read('verses-batch')).data[0].verses);
  expect((await read('verse', { verseNumber: 18 })).success).toBe(false);
  expect((await read('verses-batch', { chapters: [3, 4] })).success).toBe(false);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(cache.reserveQuota).toHaveBeenCalledTimes(1);
  process.env.API_BIBLE_LOCAL_PREVIEW = 'false';
  expect((await read('verse')).success).toBe(false);
});

test('only advertises the three online editions for local English readers, never downloads', async () => {
  const req = request('download');
  const catalog = async language => (await listCatalog({ ...req, query: { language } }, response()))
    .data.filter(row => row.source === 'API.Bible');
  const rows = await catalog('en');
  expect(rows.map(row => row.id)).toEqual(['NASB1995', 'NLT', 'AMP']);
  expect(rows.every(row => !row.redistributable && row.offlineMode === 'unavailable')).toBe(true);
  expect(await catalog('fr')).toEqual([]);
  expect((await onlineEdition(req, response())).success).toBe(false);
  req.socket.remoteAddress = '192.0.2.1';
  expect(await catalog('en')).toEqual([]);
});

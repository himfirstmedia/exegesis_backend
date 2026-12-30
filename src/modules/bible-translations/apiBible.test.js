import { createApiBibleReader } from './apiBible.js';

const day = 86400;
function setup() {
  const entries = new Map();
  const store = {
    get: async (_, key) => entries.get(key),
    set: jest.fn(async (_, key, value) => entries.set(key, value)),
    acquireLock: jest.fn(async () => ({ acquired: true, release: jest.fn() })),
    reserveQuota: jest.fn(async () => true),
  };
  const grant = {
    bibleId: 'fixture-01', scope: 'test-v1', cacheSeconds: 90 * day,
    expiresAt: Date.now() + 100 * day * 1000,
  };
  const data = { id: 'JHN.3', bibleId: grant.bibleId, content: [{ text: 'Fixture' }], copyright: 'Test' };
  const request = jest.fn(async () => ({ ok: true, json: async () => ({ data }) }));
  const authorize = jest.fn(async () => grant);
  const options = { apiKey: 'test', request, store, authorize,
    budget: { appId: 'test', remaining: 10, resetAt: grant.expiresAt } };
  return { read: createApiBibleReader(options), options, store, grant, request, authorize };
}

afterEach(() => jest.restoreAllMocks());

test('shares chapter across readers and restarts, never shares authorization or extends freshness', async () => {
  const { read, options, store, request, authorize } = setup();
  const now = Date.now();
  jest.spyOn(Date, 'now').mockReturnValue(now);
  expect(request).not.toHaveBeenCalled();
  await Promise.all(['a', 'b'].map(user => read(user, 'NLT', 'JHN.3')));
  const restarted = createApiBibleReader(options);
  await restarted('c', 'NLT', 'JHN.3');
  expect(authorize).toHaveBeenCalledTimes(3);
  expect(request).toHaveBeenCalledTimes(1);
  expect(store.reserveQuota).toHaveBeenCalledTimes(1);
  expect(store.set.mock.calls[0][3]).toBe(30 * day);
  Date.now.mockReturnValue(now + 30 * day * 1000 - 1);
  await restarted('c', 'NLT', 'JHN.3');
  expect(request).toHaveBeenCalledTimes(1);
  authorize.mockResolvedValueOnce(null);
  await expect(read('blocked', 'NLT', 'JHN.3')).rejects.toThrow('denied');
  Date.now.mockReturnValue(now + 30 * day * 1000);
  await restarted('c', 'NLT', 'JHN.3');
  expect(request).toHaveBeenCalledTimes(2);
});

test('local editions, out-of-scope editions, failed locks and exhausted budgets spend no calls', async () => {
  const { read, store, request } = setup();
  for (const id of ['Berean', 'NKJV', 'NASB2020', 'AMPC']) {
    await expect(read('a', id, 'JHN.3')).rejects.toThrow('unavailable');
  }
  store.acquireLock.mockResolvedValueOnce({ degraded: true });
  await expect(read('a', 'AMP', 'JHN.3')).rejects.toThrow('cache unavailable');
  store.reserveQuota.mockResolvedValueOnce(false);
  await expect(read('a', 'AMP', 'JHN.3')).rejects.toThrow('quota unavailable');
  expect(request).not.toHaveBeenCalled();
});

test('provider failures and wrong editions cannot poison the cache; expiry limits storage', async () => {
  const { read, store, request, grant } = setup();
  grant.expiresAt = Date.now() + 60000;
  request.mockResolvedValueOnce({ ok: false, status: 429 })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ data: { bibleId: 'wrong' } }) });
  await expect(read('a', 'NASB1995', 'JHN.3')).rejects.toThrow('429');
  await expect(read('a', 'NASB1995', 'JHN.3')).rejects.toThrow('Invalid');
  expect(store.set).not.toHaveBeenCalled();
  await read('a', 'NASB1995', 'JHN.3');
  expect(store.set.mock.calls[0][3]).toBeLessThanOrEqual(60);
});

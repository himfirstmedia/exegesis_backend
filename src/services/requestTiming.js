import { AsyncLocalStorage } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';

const timing = new AsyncLocalStorage();
const routes = new Map([
  ['/bible/get-verse-explanation-for-edit', 'explanation-edit'],
  ['/bible/add-verse-explanation', 'explanation-save'],
  ['/bible/get-admin-verses-explanations', 'explanation-list'],
  ['/admin/get-users-by-admin', 'admin-users'],
]);
const samples = new Map();

export async function timeDependency(name, work) {
  const context = timing.getStore();
  if (!context) return work();
  const start = performance.now();
  try {
    return await work();
  } finally {
    const metric = context.metrics[name] ??= { count: 0, ms: 0 };
    metric.count++;
    metric.ms += performance.now() - start;
  }
}

export function markCacheResult(result) {
  const context = timing.getStore();
  if (context) context.cache = result;
}

export function requestTiming(req, res, next) {
  const route = routes.get(req.path);
  if (process.env.REQUEST_TIMING !== 'true' || req.method !== 'POST' || !route) return next();

  const context = { metrics: {}, cache: 'none' };
  const start = performance.now();
  const json = res.json;
  res.json = function (body) {
    const metrics = Object.entries(context.metrics).map(([name, { count, ms }]) =>
      `${name};dur=${ms.toFixed(1)};desc="${count} operations"`);
    res.setHeader('Server-Timing', [`app;dur=${(performance.now() - start).toFixed(1)}`,
      `cache;desc="${context.cache}"`, ...metrics].join(', '));
    return json.call(this, body);
  };
  res.once('finish', () => {
    const duration = performance.now() - start;
    const key = `${route}:${context.cache}:${res.statusCode < 400 ? 'success' : 'error'}`;
    const recent = samples.get(key) ?? { values: [], count: 0 };
    recent.values.push(duration);
    if (recent.values.length > 100) recent.values.shift();
    recent.count++;
    samples.set(key, recent);
    if (duration >= 1000 || recent.count % 25 === 0) {
      const sorted = [...recent.values].sort((a, b) => a - b);
      const percentile = p => Math.round(sorted[Math.ceil(sorted.length * p) - 1]);
      console.info('[request-timing]', JSON.stringify({
        route, status: res.statusCode, cache: context.cache, ms: Math.round(duration),
        sampleSize: sorted.length, p50: percentile(.5), p95: percentile(.95),
        operations: context.metrics,
      }));
    }
  });
  return timing.run(context, next);
}

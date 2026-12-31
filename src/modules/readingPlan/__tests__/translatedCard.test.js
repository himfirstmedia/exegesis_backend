import { getAllReadingPlans } from '../service.js';
import { cache } from '../../../services/cacheService.js';
import { translateMany } from '../../../utils/translator.js';

jest.mock('../../../config/db.js', () => ({ prisma: {} }));
jest.mock('../../../services/cacheService.js', () => ({ cache: { get: jest.fn() } }));
jest.mock('../../../utils/translator.js', () => ({ translateMany: jest.fn() }));

const request = {lang: 'es', pageSize: 50, translatePlanId: 'B'};
beforeEach(() => {
  cache.get.mockResolvedValue({plans: [
    {planId: 'A', title: 'Other'},
    {planId: 'B', title: 'Hope', description: 'Read every day'},
  ], totalCount: 2});
});

test('translates only the requested visible plan and identifies its language', async () => {
  translateMany.mockResolvedValueOnce(['Esperanza', 'Lee cada día']);
  const result = await getAllReadingPlans(request, 'reader');
  expect(translateMany).toHaveBeenCalledWith(['Hope', 'Read every day'], 'es',
    expect.objectContaining({throwOnFailure: true, rejectUntranslated: true}));
  expect(result.data.plans).toEqual([{planId: 'B', title: 'Esperanza', description: 'Lee cada día', contentLanguage: 'es'}]);
  expect((await getAllReadingPlans({...request, translatePlanId: 'hidden'}, 'reader')).status).toBe(404);
});

test('does not send English as a successful translation when the provider fails', async () => {
  translateMany.mockRejectedValueOnce(new Error('timeout'));
  const result = await getAllReadingPlans(request, 'reader');
  expect(result.status).toBe(503);
  expect(result.data).toBeUndefined();
});

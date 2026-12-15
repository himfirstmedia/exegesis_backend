import { localizePlanLabels } from './displayLabels.js';
import { translateMany } from '../../utils/translator.js';

jest.mock('../../utils/translator.js', () => ({ translateMany: jest.fn() }));

test('localizes repeated plan labels once without changing filters or cached records', async () => {
  const row = Object.freeze({ category: 'nt', difficulty: 'medium', planId: 'NT-2' });
  translateMany.mockResolvedValue(['Novo Testamento', 'Médio']);
  const result = await localizePlanLabels([row, row, null], 'pt');
  expect(translateMany).toHaveBeenCalledWith(['New Testament', 'Medium'], 'pt');
  expect(result[0]).toEqual({ ...row, displayCategory: 'Novo Testamento', displayDifficulty: 'Médio' });
  expect(result[1]).toEqual(result[0]);
  expect(result[2]).toBeNull();
  expect(await localizePlanLabels([row], 'en')).toEqual([row]);
});

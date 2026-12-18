import { prisma } from '../../config/db.js';
import { getCatalog, getCatalogEntry } from './service.js';
import { listBibleDownloadSettings, readBibleDownloadSettings, updateBibleDownloadSetting } from './download-settings.js';

jest.mock('../../config/db.js', () => ({
  prisma: { siteSetting: { findMany: jest.fn(), upsert: jest.fn() } },
}));

jest.mock('./service.js', () => ({
  getCatalog: jest.fn(() => []),
  getCatalogEntry: jest.fn(),
}));

beforeEach(() => {
  jest.clearAllMocks();
  prisma.siteSetting.findMany.mockResolvedValue([]);
});

test('shows an unavailable NKJV row when its Scripture file is missing', async () => {
  getCatalog.mockReturnValueOnce([{
    id: 'French', name: 'French Bible', language: 'fr', languageName: 'French', redistributable: true,
  }]);
  expect(await listBibleDownloadSettings()).toEqual([
    expect.objectContaining({ id: 'French', language: 'fr', available: true }),
    expect.objectContaining({ id: 'NKJV', language: 'en', available: false, downloadEnabled: false }),
  ]);
});

test('requires permission confirmation and stores each NKJV switch change with the admin ID', async () => {
  getCatalogEntry.mockReturnValue({ shortId: 'NKJV' });
  const enable = { id: 'NKJV', enabled: true };
  expect(await updateBibleDownloadSetting(enable, 'admin-1')).toMatchObject({ status: 400 });
  expect(prisma.siteSetting.upsert).not.toHaveBeenCalled();

  expect(await updateBibleDownloadSetting({ ...enable, confirmPermission: true }, 'admin-1')).toMatchObject({
    status: 200, data: { id: 'NKJV', downloadEnabled: true },
  });
  expect(prisma.siteSetting.upsert).toHaveBeenLastCalledWith({
    where: { key: 'bibleDownload:NKJV' },
    create: { key: 'bibleDownload:NKJV', value: 'true', updatedBy: 'admin-1' },
    update: { value: 'true', updatedBy: 'admin-1' },
  });
  expect(await updateBibleDownloadSetting({ id: 'NKJV', enabled: false }, 'admin-2')).toMatchObject({
    status: 200, data: { downloadEnabled: false },
  });
  expect(prisma.siteSetting.upsert.mock.lastCall[0].update).toEqual({ value: 'false', updatedBy: 'admin-2' });

  prisma.siteSetting.findMany.mockResolvedValue([{ key: 'bibleDownload:NKJV', value: 'false' }]);
  expect(await readBibleDownloadSettings()).toEqual(new Map([['NKJV', false]]));
});

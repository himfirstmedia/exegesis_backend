import { prisma } from '../../config/db.js';
import { getCatalog, getCatalogEntry } from './service.js';
import { isRedistributable } from './licensing.js';

export const BIBLE_DOWNLOAD_SETTING_PREFIX = 'bibleDownload:';

export async function readBibleDownloadSettings() {
  const rows = await prisma.siteSetting.findMany({
    where: { key: { startsWith: BIBLE_DOWNLOAD_SETTING_PREFIX } },
    select: { key: true, value: true },
  });
  return new Map(rows.map(({ key, value }) => [
    key.slice(BIBLE_DOWNLOAD_SETTING_PREFIX.length), value === 'true',
  ]));
}

export async function listBibleDownloadSettings() {
  const catalog = getCatalog(await readBibleDownloadSettings());
  const editions = catalog.map(({ id, name, language, languageName, redistributable }) => ({
    id, name, language, languageName,
    available: true,
    downloadEnabled: redistributable,
    requiresPermissionConfirmation: id === 'NKJV',
  }));
  if (!editions.some(({ id }) => id === 'NKJV')) {
    editions.push({
      id: 'NKJV', name: 'New King James Version (NKJV)', language: 'en', languageName: 'English',
      available: false, downloadEnabled: false, requiresPermissionConfirmation: true,
    });
  }
  return editions;
}

export async function updateBibleDownloadSetting({ id, enabled, confirmPermission }, adminId) {
  if (typeof id !== 'string' || typeof enabled !== 'boolean') {
    return { status: 400, message: 'An edition ID and a boolean download setting are required' };
  }
  const entry = getCatalogEntry(id);
  if (!entry || entry.shortId !== id) {
    return { status: 404, message: 'Bible edition is unavailable' };
  }
  if (enabled && id === 'NKJV' && confirmPermission !== true) {
    return { status: 400, message: 'Confirm that the NKJV license permits public downloads' };
  }
  if (enabled && id !== 'NKJV' && !isRedistributable(entry.fileId)) {
    return { status: 403, message: 'This edition is not approved for redistribution' };
  }
  const key = `${BIBLE_DOWNLOAD_SETTING_PREFIX}${id}`;
  const value = String(enabled);
  await prisma.siteSetting.upsert({
    where: { key },
    create: { key, value, updatedBy: adminId },
    update: { value, updatedBy: adminId },
  });
  return { status: 200, message: 'Download setting saved', data: { id, downloadEnabled: enabled } };
}

import { prisma } from '../../config/db.js';
import { createSingleTool, updateSingleTool, upsertChapterTools } from './service.js';

jest.mock('../../config/db.js', () => ({
  prisma: {
    chapterStudyTool: { findUnique: jest.fn(), update: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
    strongsDictionary: { findMany: jest.fn() },
    $transaction: jest.fn(async operations => Promise.all(operations)),
  },
}));

const word = { id: 88n, strongsId: 'G26', bookName: 'John', chapter: 3n, verse: 16n, surfaceText: 'love',
  originalWord: null, transliteration: null, adminExplanation: 'Before', wordOrder: 0 };
const tool = { id: 7n, bookName: 'John', chapter: 3n, label: 'Word study', studyToolWords: [word] };
const input = { bookName: 'John', chapter: 3, toolType: 'REPEATED_WORD', label: 'Word study', verseRefs: [16] };

beforeEach(() => {
  jest.clearAllMocks();
  prisma.chapterStudyTool.findUnique.mockResolvedValue(tool);
  prisma.chapterStudyTool.update.mockResolvedValue(tool);
  prisma.chapterStudyTool.create.mockResolvedValue(tool);
  prisma.strongsDictionary.findMany.mockResolvedValue([{ strongsId: 'G26' }, { strongsId: 'H0905A' }]);
});

test('edits a word in place and omits unchanged parent fields', async () => {
  const result = await updateSingleTool('admin', { id: 7, label: tool.label,
    studyToolWords: [{ ...word, strongsId: 'g0026', adminExplanation: 'After' }] });
  expect(result.status).toBe(200);
  expect(prisma.chapterStudyTool.update).toHaveBeenCalledWith(expect.objectContaining({
    where: { id: 7n },
    data: { studyToolWords: { update: [{ where: { id: 88n }, data: { adminExplanation: 'After' } }] } },
  }));
});

test('resolves a suffix to the stored padded key for both create paths', async () => {
  const item = { ...input, studyToolWords: [{ strongsId: 'h905a', verse: 16 }] };
  expect((await createSingleTool('admin', item)).status).toBe(200);
  expect((await upsertChapterTools('admin', { ...input, items: [item] })).status).toBe(200);
  expect(prisma.chapterStudyTool.create).toHaveBeenCalledTimes(2);
  for (const [args] of prisma.chapterStudyTool.create.mock.calls) {
    expect(args.data.studyToolWords.create).toMatchObject([{ strongsId: 'H0905A', verse: 16n }]);
  }
  expect(prisma.$transaction).toHaveBeenCalledTimes(1);
});

test.each(['H589/H000', 'H1234A'])('rejects invalid or missing dictionary IDs (%s) before saving', async strongsId => {
  const item = { ...input, studyToolWords: [{ strongsId }] };
  expect((await createSingleTool('admin', item)).status).toBe(400);
  expect((await updateSingleTool('admin', { ...item, id: 7 })).status).toBe(400);
  expect((await upsertChapterTools('admin', { ...input, items: [input, item] })).status).toBe(400);
  expect(prisma.chapterStudyTool.create).not.toHaveBeenCalled();
  expect(prisma.chapterStudyTool.update).not.toHaveBeenCalled();
  expect(prisma.chapterStudyTool.deleteMany).not.toHaveBeenCalled();
});

test('leaves omitted words alone and deletes only explicitly removed words', async () => {
  await updateSingleTool('admin', { id: 7, label: tool.label });
  expect(prisma.chapterStudyTool.update).not.toHaveBeenCalled();
  await updateSingleTool('admin', { id: 7, studyToolWords: [] });
  expect(prisma.chapterStudyTool.update).toHaveBeenCalledWith(expect.objectContaining({
    data: { studyToolWords: { deleteMany: { id: { in: [88n] } } } },
  }));
});

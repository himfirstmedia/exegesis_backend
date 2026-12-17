import { readerEdition } from './readerEdition.js';

const ref = { bookName: 'Genesis', chapter: 1, verseNumber: 8, bibleVersion: 'BSB' };
const load = jest.fn(async edition => ({ verses: [{ verseNumber: 8, text: {
  NKJV: 'And God called the firmament Heaven.',
  Berean: 'God called the expanse sky.',
  KJV: 'And God called the firmament Heaven.',
}[edition] }] }));

it('uses the requested Scripture for linked headings and citations without changing cached studies', async () => {
  const entry = {
    strongsId: 'H7549',
    contextualStudies: [{ reference: ref, surfaceText: 'Expanse — raqia' }],
    verseReferences: [{ ...ref, translation: 'BSB', verseText: 'Previous edition.', verseWords: ['expanse'] }],
  };
  const before = structuredClone(entry);
  const result = await readerEdition('NKJ', load).entry(entry);
  expect(result.contextualStudies[0]).toMatchObject({
    reference: { sourceBibleVersion: 'BSB', bibleVersion: 'NKJV' }, surfaceText: 'Firmament — raqia',
  });
  expect(result.verseReferences[0]).toMatchObject({ translation: 'NKJV', verseWords: [], verseText: 'And God called the firmament Heaven.' });
  expect(load.mock.calls.filter(([id]) => id === 'NKJV')).toHaveLength(1);
  expect(entry).toEqual(before);
});

it('does not leak an earlier edition into missing verses or partially available ranges', async () => {
  const daily = { ...ref, verseEnd: 9, text: 'Old text', verseText: 'Old text' };
  expect(await readerEdition('KJV', load).daily(daily)).toMatchObject({ text: '', verseText: '', bibleVersion: 'KJV' });
  expect(await readerEdition('NKJV', load).citation({ ...ref, verseNumber: 9, verseText: 'Old text' }))
    .toMatchObject({ verseText: null, translation: 'NKJV' });
});

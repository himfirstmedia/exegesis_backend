import { editionWording } from '../ai/wording.js';
import { validVerseRange } from '../../utils/verseRange.js';

export const editionId = value => {
  if (typeof value !== 'string' || !/^[\w .-]{1,100}$/.test(value.trim())) return '';
  const id = value.trim();
  if (/^(BSB|Berean)$/i.test(id)) return 'Berean';
  return /^(NKJV?|EnglishNKJVBible)$/i.test(id) ? 'NKJV' : id;
};

// Request-scoped: never put a user's edition or adapted rows into shared DB caches.
export function readerEdition(value, load) {
  const id = editionId(value);
  const chapters = new Map();
  async function passage(ref, version = id) {
    const { bookName, chapter, verseEnd } = ref;
    const start = Number(ref.verseNumber ?? ref.verse);
    if (!version || !bookName || !chapter || !validVerseRange(start, verseEnd)) return '';
    const key = JSON.stringify([version, bookName, Number(chapter)]);
    if (!chapters.has(key)) {
      chapters.set(key, (async () => {
        const get = load || (await import('../bible-translations/service.js')).getVerses;
        const { verses } = await get(version, bookName, Number(chapter));
        return new Map(verses.map(v => [Number(v.verseNumber), v.text?.trim()]));
      })().catch(() => null));
    }
    const rows = await chapters.get(key);
    const lines = [];
    for (let n = start; n <= Number(verseEnd || start); n++) {
      const text = rows?.get(n);
      if (!text) return '';
      lines.push(Number(verseEnd) > start ? `${n}. ${text}` : text);
    }
    return lines.join('\n');
  }
  async function word(row, ref, strongsId) {
    const source = editionId(ref.bibleVersion || ref.translation);
    if (!source || source === id || !row.surfaceText) return row;
    const target = await passage(ref);
    if (!target) return row;
    const before = await passage(ref, source);
    if (!before) return row;
    const wording = editionWording(before, target);
    const mapped = wording.study({ ...row, strongsId });
    const { alignment, surfaceText, surfaceTextGloss, surfaceTextOriginal } = mapped;
    if (!['exact', 'lemma', 'aligned'].includes(alignment)) return row;
    return { ...row, surfaceText, surfaceTextGloss, surfaceTextOriginal, alignment,
      ...(row.customDefinition && source === 'Berean' && id === 'NKJV'
        ? { customDefinition: wording.adapt(row.customDefinition) } : {}) };
  }
  async function citation(ref) {
    const verseText = await passage(ref);
    const mapped = await word(ref, ref, ref.strongsId);
    return { ...mapped, sourceTranslation: ref.translation, translation: id, verseText: verseText || null,
      ...(editionId(ref.translation) !== id && { verseWords: [], ...(mapped === ref && { surfaceText: null }) }) };
  }
  async function entry(item) {
    const result = { ...item };
    if (Array.isArray(item.contextualStudies)) {
      result.contextualStudies = await Promise.all(item.contextualStudies.map(async study => {
        const ref = study.reference;
        if (!ref || !await passage(ref)) return study;
        const mapped = await word(study, ref, item.strongsId);
        return { ...mapped, reference: { ...ref, sourceBibleVersion: ref.bibleVersion, bibleVersion: id },
          ...(mapped === study && editionId(ref.bibleVersion) !== id && { alignment: 'related' }) };
      }));
    }
    if (Array.isArray(item.verseReferences)) result.verseReferences = await Promise.all(item.verseReferences.map(ref => citation({ ...ref, strongsId: item.strongsId })));
    if (Array.isArray(item.crossReferenceDetails)) result.crossReferenceDetails = await Promise.all(item.crossReferenceDetails.map(citation));
    return result;
  }
  async function references(rows) {
    return Promise.all(rows.map(async row => ({
      ...row, referenceText: await passage(row), bibleVersion: id,
    })));
  }
  async function daily(record) {
    if (!id || !record.bookName || !record.verseNumber) return record;
    const text = await passage(record);
    const result = { ...record, sourceBibleVersion: record.bibleVersion, bibleVersion: id, translation: id, text, verseText: text };
    const stored = record.crossReferences;
    let refs = stored;
    if (typeof stored === 'string') {
      try { refs = JSON.parse(stored); } catch { return result; }
    }
    if (Array.isArray(refs) && refs.every(r => r?.bookName && r.verseNumber)) {
      const resolved = await references(refs);
      result.crossReferences = typeof stored === 'string' ? JSON.stringify(resolved) : resolved;
    }
    return result;
  }
  return { id, passage, entry, word, citation, references, daily };
}

export async function editionEntries(items, version) {
  const reader = readerEdition(version);
  if (!reader.id) return items;
  return Promise.all(items.map(reader.entry));
}

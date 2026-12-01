import { localizeListPreviews } from '../admin/listPreview.js';
import { prisma } from '../../config/db.js';
import { serializeBigInt } from '../../utils/helpers.js';
import { changedFields } from '../../utils/rowPatch.js';
import { normalizeLanguage, translateMany } from '../../utils/translator.js';
import { withContentLanguage } from '../../utils/contentLanguage.js';
import { requestOverviewPackPublication } from './pack-worker.js';
import { CANONICAL_BOOK_ORDER } from '../../constants/bible-books.js';

// Admin list cards only need a small, stable subset. Keeping this separate from
// the full record prevents long prose and chapter events from being serialized
// for every card request.
const LIST_SELECT = {
  bookName: true,
  title: true,
  summary: true,
  author: true,
  keyTheme: true,
  chapters: true,
  createdBy: true,
  updatedBy: true,
  createdOn: true,
  updatedOn: true,
};
const LIST_SUMMARY_CHARS = 280;
const USER_NAME_SELECT = { id: true, firstName: true, lastName: true, username: true };

const truncate = (value, max = LIST_SUMMARY_CHARS) =>
  typeof value === 'string' && value.length > max ? `${value.slice(0, max).trimEnd()}…` : value;
const displayUserName = (user) =>
  user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() || user.username : null;

const TRANSLATABLE_FIELDS = [
  'title',
  'summary',
  'background',
  'lessons',
  'christConnection',
  'authorDetail',
  'audience',
  'dateWritten',
  'locationWritten',
  'purpose',
  'keyTheme',
];
const PARAGRAPH_SEPARATOR = /(\r?\n[ \t]*\r?\n+)/;

// Normalize an incoming keyScripture entry into the canonical structured shape:
// { bookName, chapter, verse, translation, reference, text }. Legacy entries
// stored as { reference, text } are coerced (chapter/verse parsed from reference
// when possible) so editors relying on the structured fields keep working.
const numOrNull = (val) => {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
};

const parseReferenceParts = (reference = '') => {
  const match = String(reference).match(/^(.+?)\s+(\d+):(\d+)/);
  if (!match) return {};
  return { bookName: match[1].trim(), chapter: numOrNull(match[2]), verse: numOrNull(match[3]) };
};

const normalizeKeyScripture = (entries) =>
  entries
    .filter((e) => e && typeof e === 'object')
    .map((entry) => {
      const base = {
        bookName:
          typeof entry.bookName === 'string' && entry.bookName.trim()
            ? entry.bookName.trim()
            : parseReferenceParts(entry.reference || entry.ref).bookName || '',
        chapter:
          numOrNull(entry.chapter) ??
          parseReferenceParts(entry.reference || entry.ref).chapter,
        verse:
          numOrNull(entry.verse) ??
          parseReferenceParts(entry.reference || entry.ref).verse,
        translation:
          typeof entry.translation === 'string' && entry.translation.trim()
            ? entry.translation.trim()
            : '',
        reference:
          typeof entry.reference === 'string' ? entry.reference : '',
        text: typeof entry.text === 'string' ? entry.text : '',
      };
      // Keep a display reference even if only structured fields were supplied.
      if (!base.reference && base.bookName && base.chapter && base.verse) {
        base.reference = `${base.bookName} ${base.chapter}:${base.verse}${
          base.translation ? ` (${base.translation})` : ''
        }`;
      }
      return base;
    })
    .filter((entry) => entry.bookName || entry.reference || entry.text);


const replaceParagraph = (segments, index, value) => {
  const source = segments[index] || '';
  const leadingSpace = source.match(/^[ \t]*/)?.[0] || '';
  const trailingSpace = source.match(/[ \t]*$/)?.[0] || '';
  segments[index] = leadingSpace + value.trim() + trailingSpace;
};

const getTranslationTimeoutMs = () => {
  const value = Number.parseInt(process.env.BOOK_PROLOGUE_TRANSLATION_TIMEOUT_MS, 10);
  return Number.isInteger(value) && value > 0 ? value : 8000;
};

const translateWithinBudget = async (values, target) => {
  let timeout;
  const result = await Promise.race([
    translateMany(values, target, {
      // Translate as much as possible. A single flaky field used to reject the
      // whole prologue and return the entire page in English.
      throwOnFailure: false,
      retryUnchanged: true,
    }).catch(() => null),
    new Promise((resolve) => {
      timeout = setTimeout(() => resolve(null), getTranslationTimeoutMs());
    }),
  ]).finally(() => clearTimeout(timeout));

  if (result === null) {
    console.warn(`[BookPrologues] Translation timed out for ${target}; returning source content`);
  }
  return result;
};

const translateBookPrologue = async (prologue, lang = 'en') => {
  const target = normalizeLanguage(lang);
  if (!prologue || target.toLowerCase() === 'en') return prologue;

  const translated = {
    ...prologue,
    structure: Array.isArray(prologue.structure)
      ? prologue.structure.map(item => item && typeof item === 'object' && !Array.isArray(item) ? { ...item } : item)
      : prologue.structure,
    applications: Array.isArray(prologue.applications) ? [...prologue.applications] : prologue.applications,
    mainThemes: Array.isArray(prologue.mainThemes) ? [...prologue.mainThemes] : prologue.mainThemes,
  };
  const entries = [];
  const addEntry = (value, setValue) => {
    if (typeof value !== 'string') return;
    const segments = value.split(PARAGRAPH_SEPARATOR);
    const paragraphs = segments.map((text, index) => ({ index, text: text.trim() })).filter(({ index, text }) => index % 2 === 0 && text);
    if (paragraphs.length <= 1) {
      entries.push({ value, setValue });
      return;
    }
    paragraphs.forEach(({ index, text }) => {
      entries.push({
        value: text,
        setValue: (translatedValue) => {
          replaceParagraph(segments, index, translatedValue);
          setValue(segments.join(''));
        },
      });
    });
  };

  TRANSLATABLE_FIELDS.forEach(field => {
    addEntry(translated[field], value => {
      translated[field] = value;
    });
  });
  if (Array.isArray(translated.structure)) {
    translated.structure.forEach(item => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        addEntry(item.title, value => {
          item.title = value;
        });
        if (Array.isArray(item.details)) {
          item.details = [...item.details];
          item.details.forEach((detail, index) => {
            addEntry(detail, value => { item.details[index] = value; });
          });
        }
      }
    });
  }
  if (Array.isArray(translated.applications)) {
    translated.applications.forEach((item, index) => {
      addEntry(item, value => {
        translated.applications[index] = value;
      });
    });
  }
  if (Array.isArray(translated.mainThemes)) {
    translated.mainThemes.forEach((item, index) => {
      addEntry(item, value => {
        translated.mainThemes[index] = value;
      });
    });
  }

  const values = await translateWithinBudget(entries.map(entry => entry.value), target);
  if (!values) return withContentLanguage(prologue, 'en');
  const changed = entries.some((entry, index) => values[index] !== entry.value);
  if (!changed) return withContentLanguage(prologue, 'en');
  entries.forEach((entry, index) => entry.setValue(values[index]));
  return withContentLanguage(translated, target);
};

export const getBookPrologue = async (body) => {
  const { bookName, lang = 'en' } = body || {};
  if (!bookName) return { status: 400, message: 'bookName is required' };

  const prologue = await prisma.bookPrologue.findUnique({ where: { bookName } });
  if (!prologue) return { status: 404, message: 'Book prologue not found' };
  const data = serializeBigInt(prologue);
  return { status: 200, message: 'Book prologue fetched', data: await translateBookPrologue(data, lang) };
};

export const getAllBookPrologues = async (body) => {
  const page = Math.max(0, Number.parseInt(body?.page, 10) || 0);
  const pageSize = Math.min(50, Math.max(1, Number.parseInt(body?.pageSize, 10) || 24));
  const search = typeof body?.search === 'string' ? body.search.trim() : '';
  const lang = body?.lang || 'en';
  const where = search
    ? {
        OR: [
          { bookName: { contains: search, mode: 'insensitive' } },
          { author: { contains: search, mode: 'insensitive' } },
          { summary: { contains: search, mode: 'insensitive' } },
          { keyTheme: { contains: search, mode: 'insensitive' } },
        ],
      }
    : {};

  const compact = body?.compact === true;
  const [data, total] = await Promise.all([
    prisma.bookPrologue.findMany({
      where,
      // Canonical Bible order (Genesis first), with alphabetical as a stable fallback.
      orderBy: [{ sortOrder: 'asc' }, { bookName: 'asc' }],
      skip: page * pageSize,
      take: pageSize,
      ...(compact ? { select: LIST_SELECT } : {}),
    }),
    prisma.bookPrologue.count({ where }),
  ]);

  if (compact) {
    const userIds = [...new Set(data.flatMap(item => [item.createdBy, item.updatedBy]).filter(Boolean))];
    const users = userIds.length
      ? await prisma.systemUser.findMany({ where: { id: { in: userIds } }, select: USER_NAME_SELECT })
      : [];
    const names = new Map(users.map(user => [user.id, displayUserName(user)]));
    const cards = data.map(item => ({
      bookName: item.bookName,
      title: item.title,
      summary: truncate(item.summary),
      author: item.author,
      keyTheme: item.keyTheme,
      chapters: item.chapters,
      createdOn: item.createdOn,
      updatedOn: item.updatedOn,
      createdByName: names.get(item.createdBy) || null,
      updatedByName: names.get(item.updatedBy) || null,
    }));
    return {
      status: 200,
      message: 'Book prologues fetched',
      data: { data: cards, total, hasNext: (page + 1) * pageSize < total },
    };
  }

  const serialized = data.map(item => serializeBigInt(item));
  const includeSource =
    body?.includeSource === true && String(lang || 'en').toLowerCase() !== 'en';
  const translated = body?.listPreview === true
    ? await localizeListPreviews(serialized, lang, 'prologue')
    : await Promise.all(
    serialized.map(async item => {
      const result = await translateBookPrologue(item, lang);
      return includeSource ? { ...result, source: item } : result;
    }),
  );

  return {
    status: 200,
    message: 'Book prologues fetched',
    data: { data: translated, total, hasNext: (page + 1) * pageSize < total },
  };
};

export const upsertBookPrologue = async (userId, body) => {
  const {
    bookName,
    title,
    author,
    authorDetail,
    audience,
    dateWritten,
    locationWritten,
    purpose,
    keyTheme,
    summary,
    background,
    lessons,
    chapters,
    structure,
    applications,
    keyScripture,
    mainThemes,
    keyPeople,
    keyVerses,
    christConnection,
  } = body || {};

  if (!bookName) return { status: 400, message: 'bookName is required' };
  if (!CANONICAL_BOOK_ORDER.includes(bookName)) return { status: 400, message: 'Select a valid Bible book from the list' };
  if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.trim().length > 300)) {
    return { status: 400, message: 'Title must contain between 1 and 300 characters' };
  }

  const data = {
    ...(title !== undefined ? { title: title.trim() } : {}),
    author: author || null,
    authorDetail: authorDetail || null,
    audience: audience || null,
    dateWritten: dateWritten || null,
    locationWritten: locationWritten || null,
    purpose: purpose || null,
    keyTheme: keyTheme || null,
    summary: summary || null,
    background: background || null,
    lessons: lessons || null,
    chapters: Number.isFinite(Number(chapters)) && chapters !== null && chapters !== '' ? Number(chapters) : null,
    structure: Array.isArray(structure) ? structure : [],
    applications: Array.isArray(applications) ? applications : [],
    keyScripture: Array.isArray(keyScripture) ? normalizeKeyScripture(keyScripture) : [],
    mainThemes: Array.isArray(mainThemes) ? mainThemes : [],
    keyPeople: Array.isArray(keyPeople) ? keyPeople : [],
    keyVerses: Array.isArray(keyVerses) ? keyVerses : [],
    christConnection: christConnection || null,
  };

  const where = { bookName };
  const existing = await prisma.bookPrologue.findUnique({ where });
  const supplied = Object.fromEntries(Object.entries(data).filter(([key]) => body[key] !== undefined));
  const patch = changedFields(existing, supplied);
  if (existing && !Object.keys(patch).length) {
    return { status: 200, message: 'Book prologue saved', data: serializeBigInt(existing) };
  }
  const prologue = existing
    ? await prisma.bookPrologue.update({ where, data: { ...patch, updatedBy: userId } })
    : await prisma.bookPrologue.upsert({
        where,
        create: { bookName, ...data, sortOrder: CANONICAL_BOOK_ORDER.indexOf(bookName), createdBy: userId, updatedBy: userId },
        update: { ...supplied, updatedBy: userId },
      });

  requestOverviewPackPublication();
  return { status: 200, message: 'Book prologue saved', data: serializeBigInt(prologue) };
};

export const deleteBookPrologue = async (body) => {
  const { bookName } = body || {};
  if (!bookName) return { status: 400, message: 'bookName is required' };

  const existing = await prisma.bookPrologue.findUnique({ where: { bookName } });
  if (!existing) return { status: 404, message: 'Book prologue not found' };

  await prisma.bookPrologue.delete({ where: { bookName } });
  requestOverviewPackPublication();
  return { status: 200, message: 'Book prologue deleted' };
};

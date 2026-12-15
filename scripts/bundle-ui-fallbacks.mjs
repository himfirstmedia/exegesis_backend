// Build-only. Read published source/translation pairs without modifying storage.
// Write source-indexed Metro modules so only the selected language is evaluated.
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { readUiPackObject } from '../src/services/objectStorage.js';
import { uiSource, uiLanguages, uiCarryKey, uiTranslationMap, validUiText } from '../src/modules/text-to-text-translation/ui-pack-data.js';
import { protectUiText, translateUiSpans } from '../src/modules/text-to-text-translation/ui-pack-translation.js';
import { translateWithGoogleFree } from './google-translate.mjs';
import { repairOdia } from '../src/utils/odiaTranslation.js';
import { readerLabels } from './ui-reader-labels.mjs';

const destination = new URL('../../app/src/services/translation/offline/', import.meta.url);
const languages = uiLanguages.filter(code => code !== 'en');
const subscription = ['studyPlanLocales', 'renewalAlerts'].map(name =>
  JSON.parse(fs.readFileSync(new URL(`../../app/src/features/subscription/${name}.json`, import.meta.url))));
const pending = [...languages];
const packs = new Map();
const localeRoot = new URL('../../app/src/component/language-translation/', import.meta.url);
const catalogs = ['', ...fs.readdirSync(new URL('screenLocales/', localeRoot)).map(name => `screenLocales/${name}/`)]
  .filter(dir => fs.existsSync(new URL(`${dir}en.json`, localeRoot)));
// Recover English echoes from existing UI catalogs before trying a provider.
function fillLabels(language, values) {
  const labels = new Map();
  function visit(en, target) {
    if (typeof en === 'string' && validUiText(en, target) && en !== target) {
      labels.set(en.toLowerCase(), target);
    } else if (en && typeof en === 'object') {
      for (const key of Object.keys(en)) visit(en[key], target?.[key]);
    }
  }
  for (const dir of catalogs) {
    const read = code => JSON.parse(fs.readFileSync(new URL(`${dir}${code}.json`, localeRoot)));
    visit(read('en'), read(language));
  }
  uiSource.texts.forEach((text, i) => {
    const label = labels.get(text.toLowerCase());
    // Providers frequently treat capitalized headings as acronyms, e.g.
    // "NEW PASSWORD". Prefer the existing localized label in that case.
    if ((!values[i] || /^[A-Z ]{5,}$/.test(text)) && label !== text && validUiText(text, label)) values[i] = label;
  });
}
// Recover untranslated English UI words inside non-Latin output. Do not
// rewrite identifiers, product names, citations or interpolation tokens.
const latin = new Set(['es', 'fr', 'de', 'pt', 'sw', 'it', 'fil', 'id', 'pl', 'ro', 'tr']);
const uiWords = /\b(?:verse|chapter|admin|user|save|settings|email|password|daily|login|search|journal|passage|network|plan|reading|read|study|book|word|select|share|copy|your|explanation|delete|cancel|edit|add|support|account|time|voice|quiz|prompt|context|private|reminder|lowercase|uppercase|mark|done|play|notification|listen|error|retry|refresh|welcome|open|download|sign|scripture|devotional|notes|trivia|prayer|progress|title|description|tools|update|failed|loading|please|payment|next|previous|filter|sort|apply|subscription|price|audio|group|family|free|monthly|annual|yearly|light|dark|mode|theme|start|create|reset|message|submit|send|confirm|change|language|history|clear|date|today|continue|ready|join|enabled|disabled|request|translation|answers|questions|new|clipboard|copied|narrator|browse|pitch|incomplete|favourites|hear|aloud|missed|practical|lexicon|original|actions|analytics|accuracy|advanced|beginner|intermediate)\b/i;
const mixed = text => uiWords.test(text.replace(/\{[^}]*\}/g, ''));
async function recoverMixed(language, values) {
  if (latin.has(language)) return;
  const indexes = uiSource.texts.flatMap((text, i) => text.length < 300 &&
    !/https?:|@|Him First|[a-z][A-Z]|\bDELETE\b/.test(text.replace(/\{[^}]*\}/g, '')) &&
    !uiSource.overrides[language]?.[text] && mixed(values[i] || text) ? [i] : []);
  for (let start = 0; start < indexes.length; start += 30) {
    const batch = indexes.slice(start, start + 30);
    const protectedTexts = batch.map(i => protectUiText(uiSource.texts[i]));
    const texts = protectedTexts.map(item => item.text.replace(/\b[A-Za-z]+\b/g, word =>
      uiWords.test(word) ? word.toLowerCase() : word));
    const results = await translateWithGoogleFree(texts, language);
    batch.forEach((index, i) => {
      const value = protectedTexts[i].restore(results[i]);
      if (value && !mixed(value) && value !== uiSource.texts[index]) values[index] = value;
    });
  }
  console.log(language, 'mixed labels:', indexes.length, 'remaining:', indexes.filter(i => mixed(values[i] || uiSource.texts[i])).length);
}
// Some older provider results collapse unrelated labels to one boilerplate
// value. Retrying the affected sources is safer than carrying that value.
async function recoverCollisions(language, values) {
  const groups = new Map();
  values.forEach((value, i) => {
    if (!value) return;
    if (!groups.has(value)) groups.set(value, new Set());
    groups.get(value).add(uiSource.texts[i].trim().toLowerCase());
  });
  const indexes = uiSource.texts.flatMap((text, i) => {
    const value = values[i];
    if (!value || text.length > 190 || !/[a-z]/i.test(text)) return [];
    const count = groups.get(value).size;
    const lostWords = /[a-z]{3}/i.test(text.replace(/\{[^}]*\}/g, '')) && !/\p{L}/u.test(value.replace(/\{[^}]*\}/g, ''));
    return lostWords || count >= 7 || (['ko', 'ja', 'uk'].includes(language) && count >= 3) ? [i] : [];
  });
  for (let start = 0; start < indexes.length; start += 40) {
    const batch = indexes.slice(start, start + 40);
    const items = batch.map(i => protectUiText(uiSource.texts[i]));
    const results = await translateWithGoogleFree(items.map(item => item.text), language);
    batch.forEach((index, i) => {
      const value = items[i].restore(results[i]);
      if (value && value !== uiSource.texts[index]) values[index] = value;
    });
  }
}
const reviewed = {
  ko: {
    Bible: '성경', Chapter: '장', Verse: '절', Journal: '저널', Lab: '연구실', Search: '검색',
    Settings: '설정', Home: '홈', Profile: '프로필', 'Daily Verse': '오늘의 말씀',
    'Cross References': '관련 구절', 'Cross references': '관련 구절', 'Related Verses': '관련 구절',
    'Refresh Verse': '구절 새로고침', 'Copy Verse': '구절 복사', 'Edit verse note': '구절 메모 수정',
    'Open Verse in Lab': '연구실에서 구절 열기', 'Verse Introduction': '구절 소개',
    'Reading Plan': '성경 읽기 계획', 'Word Study': '단어 연구', 'NARRATOR VOICE': '낭독 음성',
    'JOURNAL ADMIN': '저널 관리', 'JOURNAL ENTRY': '저널 항목', 'New Password': '새 비밀번호',
    'CONFIRM PASSWORD': '비밀번호 확인', 'NEW PASSWORD': '새 비밀번호',
    'Next verse': '다음 구절', 'Previous verse': '이전 구절', 'Daily Devotion': '오늘의 묵상',
  },
  ja: { Bible: '聖書', Verse: '節', 'Daily Verse': '今日の聖句', 'Cross References': '関連聖句', Acts: '使徒の働き' },
  uk: { Acts: 'Дії апостолів', 'Daily Verse': 'Вірш дня' },
  fil: { Account: 'Account', 'JOURNAL ADMIN': 'Pamamahala ng talaarawan', 'JOURNAL ENTRY': 'Tala sa talaarawan',
    '(read only)': '(para basahin lamang)', 'light mode': 'maliwanag na tema', 'time zone': 'sona ng oras' },
};
// An optional local staging directory lets interrupted builds resume without
// calling the provider twice. Never install a partially generated language set.
const stage = process.argv[2];
if (stage) fs.mkdirSync(stage, { recursive: true });
const needsRetry = text => /[a-z]{3,}\s+[a-z]{3,}/i.test(text) &&
  !/^(Microsoft Edge TTS|NET Bible|Lordsbook Daily|🎉 FAITH REELS —|Adrian Ostendauf|Allyson Tibaldi|Eric Johnson|Andrew Kamuli|Alkitab Suci|Bahasa Indonesia|Biblia Takatifu|Kutsal Kitap|Sacra Bibbia|Santa Biblia|Heilige Bibel|Sainte Bible)$/i.test(text);
async function build(language) {
  const checkpoint = stage && path.join(stage, `${uiSource.revision}-${language}.json`);
  if (checkpoint && fs.existsSync(checkpoint)) {
    const values = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
    if (Array.isArray(values) && values.length === uiSource.texts.length &&
        values.every((value, i) => value === null || validUiText(uiSource.texts[i], value))) {
      packs.set(language, values);
      return;
    }
  }
  const carry = await readUiPackObject(uiCarryKey(language));
  if (carry?.language !== language) throw new Error(`Missing carry: ${language}`);
  const lookup = uiTranslationMap(carry);
  const authored = new Map(Object.entries(uiSource.overrides[language] || {}));
  for (const data of subscription) {
    if (typeof data.en === 'string') authored.set(data.en, data[language]);
    else for (const [key, value] of Object.entries(data.en)) authored.set(value, data[language][key]);
  }
  authored.set('KRV', 'KRV');
  const missing = uiSource.texts.filter(text => !authored.has(text) &&
    (!lookup.has(text) || (lookup.get(text) === text && needsRetry(text))));
  if (missing.length > 500) throw new Error(`Refresh ${language} carry before bundling (${missing.length} missing)`);
  for (let start = 0; start < missing.length; start += 40) {
    const batch = missing.slice(start, start + 40);
    const protectedTexts = batch.map(text => {
      // Title case sometimes makes providers interpret actions as proper names.
      const retry = lookup.get(text) === text && !/Bible|Translation|Version|Exegesis|Lordsbook|Media Group|Strong's/.test(text);
      const phrase = retry ? text.replace(/\b[A-Z][a-z]+\b/g, word => word.toLowerCase()) : text;
      return protectUiText(phrase.replace('Him First Media Group', '{brand}'));
    });
    const values = await translateWithGoogleFree(protectedTexts.map(item => item.text), language);
    for (const [i, text] of batch.entries()) {
      const translated = protectedTexts[i].restore(values[i]) ||
        await translateUiSpans(text.replace('Him First Media Group', '{brand}'), language, translateWithGoogleFree);
      lookup.set(text, translated.replace('{brand}', 'Him First Media Group'));
    }
  }
  const translations = uiSource.texts.map(text => {
    const value = authored.get(text) ?? lookup.get(text);
    if (!validUiText(text, value)) throw new Error(`Invalid ${language}: ${text}`);
    return value === text ? null : value;
  });
  packs.set(language, translations);
  if (checkpoint) fs.writeFileSync(checkpoint, JSON.stringify(translations));
  console.log(language, 'generated:', missing.length, 'phrase echoes:', translations.filter((v,i) => !v && needsRetry(uiSource.texts[i])).length);
}
await Promise.all(Array.from({ length: 3 }, async () => {
  while (pending.length) {
    const language = pending.shift();
    try {
      await build(language);
      const values = packs.get(language);
      fillLabels(language, values);
      await recoverCollisions(language, values);
      await recoverMixed(language, values);
      const fixed = { ...reviewed[language], ...uiSource.overrides[language] };
      const readerLabel = readerLabels(language);
      uiSource.texts.forEach((text, i) => {
        const label = readerLabel(text) || fixed[text] || reviewed[language]?.[text.toUpperCase()];
        if (validUiText(text, label)) values[i] = label === text ? null : label;
      });
      if (language === 'or') packs.set(language, values.map(repairOdia));
    } catch (error) {
      packs.delete(language);
      console.error(language, error.message);
    }
  }
}));
if (packs.size !== languages.length) throw new Error(`Incomplete offline set: ${packs.size}/${languages.length}`);
fs.mkdirSync(destination, { recursive: true });
for (const language of languages) {
  const values = packs.get(language);
  fs.writeFileSync(new URL(`${language}.json`, destination), JSON.stringify(values) + '\n');
}
fs.writeFileSync(new URL('index.ts', destination), `// Generated by backend/scripts/bundle-ui-fallbacks.mjs
export const revision = '${uiSource.revision}';
export const loaders: Record<string, () => (string | null)[]> = {
${languages.map(lang => `  ${lang}: () => require('./${lang}.json'),`).join('\n')}
};
`);

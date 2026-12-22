import { MsEdgeTTS, OUTPUT_FORMAT } from "msedge-tts";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { cache as redisCache } from "../../services/cacheService.js";
import {
  getLordsbookVoices,
  synthesizeLordsbookSpeech,
} from "../../services/lordsbookGateway.js";

// Microsoft moved Edge Read Aloud synthesis off speech.platform.bing.com in
// October 2026. Published msedge-tts versions still target the retired URL,
// which now returns 403. Keep the library's streaming implementation while
// overriding only its connection URL until the upstream fix is released.
const EDGE_TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const EDGE_WEBSOCKET_URL =
  "wss://api.msedgeservices.com/tts/cognitiveservices/websocket/v1";

export const buildEdgeSynthUrl = async () => {
  const seconds = Math.floor(Date.now() / 1000) + 11644473600;
  const windowsTicks = (seconds - (seconds % 300)) * 10000000;
  const secMsGec = crypto
    .createHash("sha256")
    .update(`${windowsTicks}${EDGE_TRUSTED_CLIENT_TOKEN}`)
    .digest("hex")
    .toUpperCase();
  const connectionId = crypto.randomUUID();
  const params = new URLSearchParams({
    "Ocp-Apim-Subscription-Key": EDGE_TRUSTED_CLIENT_TOKEN,
    "Sec-MS-GEC": secMsGec,
    "Sec-MS-GEC-Version": "1-143.0.3650.96",
    ConnectionId: connectionId,
  });
  return `${EDGE_WEBSOCKET_URL}?${params}`;
};

MsEdgeTTS.getSynthUrl = buildEdgeSynthUrl;

const REDIS_CACHE_TTL = parseInt(process.env.REDIS_CACHE_TTL, 10) || 86400; // 24h
const REDIS_NAMESPACE = "tts";
const LORDSBOOK_VOICE_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_LORDSBOOK_VOICE = "bm_george";

const getTtsProvider = () => {
  const lordsbookEnabled =
    (process.env.LORDSBOOK_TTS_ENABLE ?? "false").trim().toLowerCase() ===
    "true";
  return lordsbookEnabled ? "lordsbook" : "edge";
};

const isEnglishNarrator = id => /^[ab][fm]_(?!santa$)[a-z0-9_]+$/i.test(id);
const getDefaultLordsbookVoice = () =>
  isEnglishNarrator(process.env.LORDSBOOK_DEFAULT_VOICE)
    ? process.env.LORDSBOOK_DEFAULT_VOICE : DEFAULT_LORDSBOOK_VOICE;

// The app may still hold a persisted "lordsbook" provider lock after the
// server switches it off. Fall back to Edge (don't fail the verse) and warn
// once a minute instead of on every request.
let lastLordsbookDisabledWarnAt = 0;
const warnLordsbookDisabled = () => {
  const now = Date.now();
  if (now - lastLordsbookDisabledWarnAt < 60_000) return;
  lastLordsbookDisabledWarnAt = now;
  console.warn(
    "[TTS] Lordsbook requested but disabled on this server; using Edge TTS",
  );
};

// ── In-memory TTS cache ────────────────────────────────────────────────────
const TTS_CACHE = new Map();
const CACHE_MAX = 50;
const CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

const getCacheKey = (text, voiceId, speed, provider = "edge") => {
  const hash = crypto.createHash("md5").update(text).digest("hex");
  return `v2:${provider}:${hash}:${voiceId || "default"}:${speed || 1.0}`;
};

/**
 * The Lordsbook upstream derives its audio cache key from the text alone, not
 * the narrator. The first voice used for a verse therefore stays cached for
 * every later voice, so changing the narrator replayed the same clip. Append a
 * deterministic, silent marker built from zero-width characters so each
 * narrator maps to its own upstream cache entry; repeat reads of the same
 * narrator still share one entry. Applied after transformTextForTTS so the
 * normal punctuation transforms still run on the real text.
 */
export const getLordsbookVoiceCacheMarker = (voice) => {
  const digest = crypto.createHash("md5").update(String(voice)).digest();
  let marker = "\u200B";
  for (let i = 0; i < 24; i += 1) {
    marker += digest[i % digest.length] & 1 ? "\u200C" : "\u200B";
  }
  return marker;
};

// ── Sentence-pause compression (Edge TTS, reused by Lordsbook) ────────────
// Edge TTS inserts ~1.2s of silence at every sentence boundary ("full stop
// pause"), which makes verse playback drag. The free endpoint rejects
// <break> and mstts:silence (silently returns empty audio), so the only
// reliable lever is text-level: converting sentence-ending periods into
// commas cuts the pause to ~250ms while ? and ! keep their natural
// question/exclamation intonation. Lordbook has no SSML so it gets the same
// treatment as Edge so chapter reading keeps a uniform cadence.
const ABBREVIATIONS =
  /\b(mr|mrs|ms|dr|prof|sr|jr|st|mt|cf|vs|vol|ch|pp|no|approx|etc|e\.g|i\.e)\./gi;
const DOT_PLACEHOLDER = "\u0001";

const transformTextForTTS = (text) => {
  // Protect known abbreviations so their periods are never mistaken for
  // sentence boundaries ("Mr. Smith", "cf. John 3:16")
  const masked = text.replace(ABBREVIATIONS, (m) =>
    m.replace(/\./g, DOT_PLACEHOLDER),
  );
  return (
    masked
      // 1) Periods ending a sentence — or sitting before a closing
      //    quote/paren ("...light." / "...so.)") — become commas
      //    (~1.2s pause -> ~250ms). Requires 2+ preceding letters so single
      //    initials ("v. 2", "U.S.") survive. ? and ! keep their natural
      //    question/exclamation intonation.
      .replace(/([a-z\u00C0-\u024F]{2,}|["”')\]])\.(?=[\s"”')\]])/gi, "$1,")
      // 2) Prefer the comma after a closing quote/paren for cleaner phrasing:
      //    'light," next' -> 'light", next'
      .replace(/,(["”')\]])/g, "$1,")
      // 3) Collapse any doubled spaces left behind
      .replace(/\s{2,}/g, " ")
      .trim()
      // Restore abbreviation periods
      .replace(/\u0001/g, ".")
  );
};

// Preserve sentence boundaries and native intonation outside English.
const transformTextForEdge = (text, voice) =>
  voice.startsWith("en-") ? transformTextForTTS(text) : text;

const getFromCache = (key) => {
  const entry = TTS_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.time > CACHE_TTL_MS) {
    TTS_CACHE.delete(key);
    return null;
  }
  entry.time = Date.now(); // refresh on access
  return entry.buffer;
};

const setInCache = (key, buffer) => {
  if (TTS_CACHE.size >= CACHE_MAX) {
    const oldest = TTS_CACHE.keys().next().value;
    if (oldest) TTS_CACHE.delete(oldest);
  }
  TTS_CACHE.set(key, { buffer, time: Date.now() });
};

// ── In-memory timings cache (audio + word offsets) ─────────────────────────
const TTS_TIMINGS_CACHE = new Map();

const getTimingsFromCache = (key) => {
  const entry = TTS_TIMINGS_CACHE.get(key);
  if (!entry) return null;
  if (Date.now() - entry.time > CACHE_TTL_MS) {
    TTS_TIMINGS_CACHE.delete(key);
    return null;
  }
  entry.time = Date.now(); // refresh on access
  return entry;
};

const setTimingsInCache = (key, audioBuffer, wordOffsetsMs) => {
  if (TTS_TIMINGS_CACHE.size >= CACHE_MAX) {
    const oldest = TTS_TIMINGS_CACHE.keys().next().value;
    if (oldest) TTS_TIMINGS_CACHE.delete(oldest);
  }
  TTS_TIMINGS_CACHE.set(key, { audioBuffer, wordOffsetsMs, time: Date.now() });
};

// ── Redis-backed cache (survives restarts, shared across instances) ────────
const getRedisAudio = async (key) => {
  try {
    const data = await redisCache.get(REDIS_NAMESPACE, `${key}:audio`);
    if (
      data &&
      typeof data.audioBase64 === "string" &&
      data.audioBase64.length > 0
    ) {
      return Buffer.from(data.audioBase64, "base64");
    }
  } catch {}
  return null;
};

const setRedisAudio = async (key, audioBuffer) => {
  try {
    await redisCache.set(
      REDIS_NAMESPACE,
      `${key}:audio`,
      { audioBase64: audioBuffer.toString("base64") },
      REDIS_CACHE_TTL,
    );
  } catch {}
};

const getRedisTimings = async (key) => {
  try {
    const data = await redisCache.get(REDIS_NAMESPACE, `${key}:timings`);
    if (
      data &&
      typeof data.audioBase64 === "string" &&
      data.audioBase64.length > 0
    ) {
      return {
        audioBuffer: Buffer.from(data.audioBase64, "base64"),
        wordOffsetsMs: Array.isArray(data.wordOffsetsMs)
          ? data.wordOffsetsMs
          : [],
      };
    }
  } catch {}
  return null;
};

const setRedisTimings = async (key, audioBuffer, wordOffsetsMs) => {
  try {
    await redisCache.set(
      REDIS_NAMESPACE,
      `${key}:timings`,
      { audioBase64: audioBuffer.toString("base64"), wordOffsetsMs },
      REDIS_CACHE_TTL,
    );
  } catch {}
};

// ── Edge TTS voices (free, Microsoft Neural) ──────────────────────────────
// Ryan is deliberately FIRST: it is the app's default reading voice, and any
// client-side "pick the first voice" fallback must land on it.
const edgeVoice = (name, voiceId, language) => ({
  name,
  voiceId,
  source: "edge",
  category: "Neural",
  language,
});

const EDGE_VOICES = [
  // English first: Ryan is the app default and "pick the first voice" must land
  // on it.
  edgeVoice("Ryan (Male)", "en-GB-RyanNeural", "en"),
  edgeVoice("Jenny (Female)", "en-US-JennyNeural", "en"),
  edgeVoice("Aria (Female)", "en-US-AriaNeural", "en"),
  edgeVoice("Guy (Male)", "en-US-GuyNeural", "en"),
  edgeVoice("Christopher (Male)", "en-US-ChristopherNeural", "en"),
  edgeVoice("Emma (Female)", "en-US-EmmaNeural", "en"),
  edgeVoice("Brian (Male)", "en-US-BrianNeural", "en"),
  edgeVoice("Sonia (Female)", "en-GB-SoniaNeural", "en"),
  // Multilingual Edge neural voices. Edge synthesizes silence when the voice
  // locale does not match the text, so non-English requests must resolve to a
  // voice in the same language (see resolveEdgeVoiceForLanguage).
  edgeVoice("Dmitry (Male)", "ru-RU-DmitryNeural", "ru"),
  edgeVoice("Svetlana (Female)", "ru-RU-SvetlanaNeural", "ru"),
  edgeVoice("Álvaro · España (Male)", "es-ES-AlvaroNeural", "es"),
  edgeVoice("Elvira · España (Female)", "es-ES-ElviraNeural", "es"),
  edgeVoice("Jorge · México (Male)", "es-MX-JorgeNeural", "es"),
  edgeVoice("Dalia · México (Female)", "es-MX-DaliaNeural", "es"),
  edgeVoice("Gonzalo · Colombia (Male)", "es-CO-GonzaloNeural", "es"),
  edgeVoice("Salomé · Colombia (Female)", "es-CO-SalomeNeural", "es"),
  edgeVoice("Tomás · Argentina (Male)", "es-AR-TomasNeural", "es"),
  edgeVoice("Elena · Argentina (Female)", "es-AR-ElenaNeural", "es"),
  edgeVoice("Henri · France (Male)", "fr-FR-HenriNeural", "fr"),
  edgeVoice("Denise · France (Female)", "fr-FR-DeniseNeural", "fr"),
  edgeVoice("Antoine · Canada (Male)", "fr-CA-AntoineNeural", "fr"),
  edgeVoice("Sylvie · Canada (Female)", "fr-CA-SylvieNeural", "fr"),
  edgeVoice("Nam Minh (Male)", "vi-VN-NamMinhNeural", "vi"),
  edgeVoice("Hoai My (Female)", "vi-VN-HoaiMyNeural", "vi"),
  edgeVoice("Conrad (Male)", "de-DE-ConradNeural", "de"),
  edgeVoice("Katja (Female)", "de-DE-KatjaNeural", "de"),
  edgeVoice("Antonio (Male)", "pt-BR-AntonioNeural", "pt"),
  edgeVoice("Francisca (Female)", "pt-BR-FranciscaNeural", "pt"),
  edgeVoice("Diego (Male)", "it-IT-DiegoNeural", "it"),
  edgeVoice("Elsa (Female)", "it-IT-ElsaNeural", "it"),
  edgeVoice("Hamed (Male)", "ar-SA-HamedNeural", "ar"),
  edgeVoice("Zariyah (Female)", "ar-SA-ZariyahNeural", "ar"),
  edgeVoice("Madhur (Male)", "hi-IN-MadhurNeural", "hi"),
  edgeVoice("Swara (Female)", "hi-IN-SwaraNeural", "hi"),
  edgeVoice("Bashkar (Male)", "bn-IN-BashkarNeural", "bn"),
  edgeVoice("Tanishaa (Female)", "bn-IN-TanishaaNeural", "bn"),
  edgeVoice("Valluvar (Male)", "ta-IN-ValluvarNeural", "ta"),
  edgeVoice("Pallavi (Female)", "ta-IN-PallaviNeural", "ta"),
  edgeVoice("Mohan (Male)", "te-IN-MohanNeural", "te"),
  edgeVoice("Shruti (Female)", "te-IN-ShrutiNeural", "te"),
  edgeVoice("Manohar (Male)", "mr-IN-ManoharNeural", "mr"),
  edgeVoice("Aarohi (Female)", "mr-IN-AarohiNeural", "mr"),
  edgeVoice("Niranjan (Male)", "gu-IN-NiranjanNeural", "gu"),
  edgeVoice("Dhwani (Female)", "gu-IN-DhwaniNeural", "gu"),
  edgeVoice("Gagan (Male)", "kn-IN-GaganNeural", "kn"),
  edgeVoice("Sapna (Female)", "kn-IN-SapnaNeural", "kn"),
  edgeVoice("Midhun (Male)", "ml-IN-MidhunNeural", "ml"),
  edgeVoice("Sobhana (Female)", "ml-IN-SobhanaNeural", "ml"),
  edgeVoice("Ojas (Male)", "pa-IN-OjasNeural", "pa"),
  edgeVoice("Vaani (Female)", "pa-IN-VaaniNeural", "pa"),
  edgeVoice("Asad (Male)", "ur-PK-AsadNeural", "ur"),
  edgeVoice("Uzma (Female)", "ur-PK-UzmaNeural", "ur"),
  edgeVoice("Sagar (Male)", "ne-NP-SagarNeural", "ne"),
  edgeVoice("Hemkala (Female)", "ne-NP-HemkalaNeural", "ne"),
  edgeVoice("Sukant (Male)", "or-IN-SukantNeural", "or"),
  edgeVoice("Subhasini (Female)", "or-IN-SubhasiniNeural", "or"),
  edgeVoice("Yunxi (Male)", "zh-CN-YunxiNeural", "zh"),
  edgeVoice("Xiaoxiao (Female)", "zh-CN-XiaoxiaoNeural", "zh"),
  edgeVoice("Keita (Male)", "ja-JP-KeitaNeural", "ja"),
  edgeVoice("Nanami (Female)", "ja-JP-NanamiNeural", "ja"),
  edgeVoice("인준 (Male)", "ko-KR-InJoonNeural", "ko"),
  edgeVoice("선희 (Female)", "ko-KR-SunHiNeural", "ko"),
  edgeVoice("Ardi (Male)", "id-ID-ArdiNeural", "id"),
  edgeVoice("Gadis (Female)", "id-ID-GadisNeural", "id"),
  edgeVoice("Ahmet (Male)", "tr-TR-AhmetNeural", "tr"),
  edgeVoice("Emel (Female)", "tr-TR-EmelNeural", "tr"),
  edgeVoice("Marek (Male)", "pl-PL-MarekNeural", "pl"),
  edgeVoice("Zofia (Female)", "pl-PL-ZofiaNeural", "pl"),
  edgeVoice("Ostap (Male)", "uk-UA-OstapNeural", "uk"),
  edgeVoice("Polina (Female)", "uk-UA-PolinaNeural", "uk"),
  edgeVoice("Emil (Male)", "ro-RO-EmilNeural", "ro"),
  edgeVoice("Alina (Female)", "ro-RO-AlinaNeural", "ro"),
  edgeVoice("Nestoras (Male)", "el-GR-NestorasNeural", "el"),
  edgeVoice("Athina (Female)", "el-GR-AthinaNeural", "el"),
  edgeVoice("Avri (Male)", "he-IL-AvriNeural", "he"),
  edgeVoice("Hila (Female)", "he-IL-HilaNeural", "he"),
  edgeVoice("Rafiki (Male)", "sw-KE-RafikiNeural", "sw"),
  edgeVoice("Zuri (Female)", "sw-KE-ZuriNeural", "sw"),
  edgeVoice("Angelo (Male)", "fil-PH-AngeloNeural", "fil"),
  edgeVoice("Blessica (Female)", "fil-PH-BlessicaNeural", "fil"),
];

// Default narrator per BCP-47 primary language for the app's supported locales.
const EDGE_DEFAULT_VOICE_BY_LANGUAGE = {
  en: "en-GB-RyanNeural",
  ru: "ru-RU-DmitryNeural",
  es: "es-ES-AlvaroNeural",
  fr: "fr-FR-HenriNeural",
  vi: "vi-VN-NamMinhNeural",
  de: "de-DE-ConradNeural",
  pt: "pt-BR-AntonioNeural",
  it: "it-IT-DiegoNeural",
  ar: "ar-SA-HamedNeural",
  hi: "hi-IN-MadhurNeural",
  bn: "bn-IN-BashkarNeural",
  ta: "ta-IN-ValluvarNeural",
  te: "te-IN-MohanNeural",
  mr: "mr-IN-ManoharNeural",
  gu: "gu-IN-NiranjanNeural",
  kn: "kn-IN-GaganNeural",
  ml: "ml-IN-MidhunNeural",
  pa: "pa-IN-OjasNeural",
  ur: "ur-PK-AsadNeural",
  ne: "ne-NP-SagarNeural",
  or: "or-IN-SukantNeural",
  zh: "zh-CN-YunxiNeural",
  ja: "ja-JP-KeitaNeural",
  ko: "ko-KR-InJoonNeural",
  id: "id-ID-ArdiNeural",
  tr: "tr-TR-AhmetNeural",
  pl: "pl-PL-MarekNeural",
  uk: "uk-UA-OstapNeural",
  ro: "ro-RO-EmilNeural",
  el: "el-GR-NestorasNeural",
  he: "he-IL-AvriNeural",
  sw: "sw-KE-RafikiNeural",
  fil: "fil-PH-AngeloNeural",
};

const LORDSBOOK_VOICE_PREFIXES = {
  af: { locale: "American English", gender: "Female" },
  am: { locale: "American English", gender: "Male" },
  bf: { locale: "British English", gender: "Female" },
  bm: { locale: "British English", gender: "Male" },
  ef: { locale: "Spanish", gender: "Female" },
  em: { locale: "Spanish", gender: "Male" },
  ff: { locale: "French", gender: "Female" },
  fm: { locale: "French", gender: "Male" },
  hf: { locale: "Hindi", gender: "Female" },
  hm: { locale: "Hindi", gender: "Male" },
  if: { locale: "Italian", gender: "Female" },
  im: { locale: "Italian", gender: "Male" },
  jf: { locale: "Japanese", gender: "Female" },
  jm: { locale: "Japanese", gender: "Male" },
  pf: { locale: "Portuguese", gender: "Female" },
  pm: { locale: "Portuguese", gender: "Male" },
  zf: { locale: "Mandarin Chinese", gender: "Female" },
  zm: { locale: "Mandarin Chinese", gender: "Male" },
};

// The Kokoro voice prefix already fixes the accent/language (bm_ = British
// male, ff_ = French female, ...). Clients that don't send a `lang` (the web
// player, older app builds) used to forward `lang: null` upstream; deriving it
// from the resolved narrator keeps the language and the voice consistent and
// keeps the synthesis log meaningful.
const LORDSBOOK_LANGUAGE_BY_VOICE_PREFIX = {
  af: "en",
  am: "en",
  bf: "en",
  bm: "en",
  ef: "es",
  em: "es",
  ff: "fr",
  fm: "fr",
  hf: "hi",
  hm: "hi",
  if: "it",
  im: "it",
  jf: "ja",
  jm: "ja",
  pf: "pt",
  pm: "pt",
  zf: "zh",
  zm: "zh",
  de: "de",
  ko: "ko",
};

const LEGACY_LORDSBOOK_VOICE_ALIASES = {
  "en-GB-RyanNeural": "bm_george",
  "en-US-JennyNeural": "af_heart",
  "en-US-AriaNeural": "af_nova",
  "en-US-GuyNeural": "am_adam",
  "en-US-ChristopherNeural": "am_michael",
  "en-US-EmmaNeural": "bf_emma",
  "en-US-BrianNeural": "bm_daniel",
  "en-GB-SoniaNeural": "bf_alice",
  "en-US-DavisNeural": "am_eric",
  "21m00Tcm4TlvDq8ikWAM": "af_heart",
  pNInz6obpgDQGcFmaJgB: "am_adam",
  EXAVITQu4vr2J3Ql38jY: "af_bella",
  piTKgcLEGmPE4e6mEKli: "af_nicole",
};

// Reverse lookup: a Kokoro voice id back to its legacy Edge narrator, so an
// Edge fallback keeps the same narrator identity the user actually picked.
const LORDSBOOK_TO_LEGACY_VOICES = Object.fromEntries(
  Object.entries(LEGACY_LORDSBOOK_VOICE_ALIASES).map(([legacy, lordsbook]) => [
    lordsbook,
    legacy,
  ]),
);

let lordsbookVoiceCache = null;
let lordsbookVoiceRequest = null;
const lordsbookSynthesisInFlight = new Map();

// ── Lordsbook voice map per BCP-47 primary language ────────────────────────
// Only real Kokoro voices from the gateway's `GET /voices` may appear here.
// Do NOT spread EDGE_DEFAULT_VOICE_BY_LANGUAGE: Edge IDs such as
// `hi-IN-MadhurNeural` are rejected by the TTS provider with
// "TTS generation failed: Voice … not found in available voices". Languages
// Kokoro does not voice fall through to the app default instead.
export const LORDSBOOK_DEFAULT_VOICE_BY_LANGUAGE = {
  // Voice-prefix keys (bm_ = British male, af_ = American female, ...).
  af: "af_heart",
  am: "am_adam",
  bf: "bf_emma",
  bm: "bm_george",
  ef: "ef_dora",
  em: "em_alex",
  ff: "ff_siwis",
  hf: "hf_alpha",
  hm: "hm_omega",
  if: "if_sara",
  im: "im_nicola",
  jf: "jf_alpha",
  jm: "jm_kumo",
  pf: "pf_dora",
  pm: "pm_alex",
  zf: "zf_xiaoxiao",
  zm: "zm_yunyang",
  // BCP-47 primary language keys for the locales Kokoro voices.
  en: "bm_george",
  es: "em_alex",
  fr: "ff_siwis",
  pt: "pm_alex",
  it: "im_nicola",
  ja: "jm_kumo",
  zh: "zm_yunyang",
  hi: "hm_omega",
};

const LORDSBOOK_MAX_SPEED = Number(process.env.LORDSBOOK_MAX_SPEED) || 2.0;
const LORDSBOOK_MIN_SPEED = Number(process.env.LORDSBOOK_MIN_SPEED) || 0.5;

const clampLordsbookSpeed = (speed) => {
  const v = Number(speed);
  if (!Number.isFinite(v)) return DEFAULT_TTS_SPEED;
  return Math.min(LORDSBOOK_MAX_SPEED, Math.max(LORDSBOOK_MIN_SPEED, v));
};

// ── Lordsbook TTS load guard ────────────────────────────────────────────────
// Kokoro synthesis is ~real-time (a verse costs seconds of CPU/GPU). Firing
// every prefetch window at the upstream simultaneously overflows its queue and
// triggers 502s, so network calls are concurrency-capped. A circuit breaker
// turns Lordsbook off (dropping to Edge) after repeated failures so a slow or
// half-open upstream can't stall the reader for minutes.
const readPositiveInt = (name, fallback) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
};

// Kokoro synthesis is slower than real-time on the upstream (measured ~2x for
// a single serialized verse), so a one-at-a-time queue can never stay ahead of
// playback: every verse boundary drains the client buffer. Bounded concurrency
// is the only way to raise sustained throughput, and measurements show the
// upstream scales cleanly (4 concurrent ≈ real-time, 6 concurrent ≈ 1.3x) while
// still returning 200s. The cap keeps us far below the load that used to
// trigger 502s; queue order still gives on-demand playback priority over
// speculative prefetches.
const LORDSBOOK_MAX_CONCURRENCY = readPositiveInt(
  "LORDSBOOK_MAX_CONCURRENCY",
  4,
);
const BREAKER_WINDOW_MS = 60_000;
const BREAKER_THRESHOLD = readPositiveInt("LORDSBOOK_BREAKER_THRESHOLD", 3);
const BREAKER_COOLDOWN_MS = readPositiveInt(
  "LORDSBOOK_BREAKER_COOLDOWN_MS",
  5 * 60_000,
);
const BREAKER_PROBE_INTERVAL_MS = readPositiveInt(
  "LORDSBOOK_BREAKER_PROBE_INTERVAL_MS",
  15_000,
);

let lordsbookActive = 0;
const lordsbookQueue = [];
let lordsbookBreaker = { failures: [], cooldownUntil: 0 };
let lordsbookLastProbeAt = 0;

const pollLordsbookQueue = () => {
  while (lordsbookActive < LORDSBOOK_MAX_CONCURRENCY && lordsbookQueue.length) {
    const { job, resolve, reject } = lordsbookQueue.shift();
    lordsbookActive += 1;
    job()
      .then(resolve, reject)
      .finally(() => {
        lordsbookActive -= 1;
        pollLordsbookQueue();
      });
  }
};

const runLordsbookConstrained = (job, priority, cacheKey) =>
  new Promise((resolve, reject) => {
    const item = { job, resolve, reject, priority, cacheKey };
    if (priority === "high") {
      const firstLow = lordsbookQueue.findIndex(
        (queued) => queued.priority !== "high",
      );
      lordsbookQueue.splice(
        firstLow === -1 ? lordsbookQueue.length : firstLow,
        0,
        item,
      );
    } else {
      lordsbookQueue.push(item);
    }
    pollLordsbookQueue();
  });

const cancelQueuedLordsbookPrefetch = (reason) => {
  for (let index = lordsbookQueue.length - 1; index >= 0; index -= 1) {
    if (lordsbookQueue[index].priority === "high") continue;
    const [queued] = lordsbookQueue.splice(index, 1);
    queued.reject(reason);
  }
};

const lordsbookBreakerOpen = () => Date.now() < lordsbookBreaker.cooldownUntil;

const recordLordsbookSuccess = () => {
  lordsbookBreaker.failures = [];
};

const recordLordsbookFailure = () => {
  const now = Date.now();
  lordsbookBreaker.failures = [
    ...lordsbookBreaker.failures.filter((t) => now - t < BREAKER_WINDOW_MS),
    now,
  ];
  if (lordsbookBreaker.failures.length >= BREAKER_THRESHOLD) {
    lordsbookBreaker.cooldownUntil = now + BREAKER_COOLDOWN_MS;
    lordsbookLastProbeAt = now;
    console.warn(
      `[TTS] Lordsbook breaker tripped after ${BREAKER_THRESHOLD} failures; using Edge for ${BREAKER_COOLDOWN_MS / 1000}s`,
    );
  }
};

// The provider the app is told about must match the provider that actually
// synthesizes, otherwise a reading alternates narrators per verse. While the
// Lordsbook breaker is open we therefore report and use Edge for EVERYTHING
// (voice list + synthesis), so a degraded window plays one coherent narrator.
const getEffectiveTtsProvider = () => {
  if (getTtsProvider() !== "lordsbook") return "edge";
  return lordsbookBreakerOpen() ? "edge" : "lordsbook";
};

export const resetLordsbookBreaker = () => {
  lordsbookBreaker.failures = [];
  lordsbookBreaker.cooldownUntil = 0;
  lordsbookLastProbeAt = 0;
};

const formatVoiceName = (voiceId) => {
  const [prefix, ...nameParts] = voiceId.split("_");
  const metadata = LORDSBOOK_VOICE_PREFIXES[prefix];
  const displayName = nameParts
    .join(" ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
  return metadata
    ? `${displayName} (${metadata.locale}, ${metadata.gender})`
    : displayName || voiceId;
};

const formatLordsbookVoice = (voiceId) => {
  const metadata = LORDSBOOK_VOICE_PREFIXES[voiceId.slice(0, 2)];
  return {
    name: formatVoiceName(voiceId),
    voiceId,
    source: "api",
    category: metadata
      ? `Kokoro · ${metadata.locale}`
      : // Unknown prefix format: don't show raw ID or "Kokoro · undefined".
        voiceId.includes("_")
        ? "Kokoro (unknown format)"
        : "Kokoro",
  };
};

const loadLordsbookVoiceIds = async () => {
  if (
    lordsbookVoiceCache &&
    Date.now() - lordsbookVoiceCache.loadedAt < LORDSBOOK_VOICE_CACHE_TTL_MS
  ) {
    return lordsbookVoiceCache.voices;
  }
  if (lordsbookVoiceRequest) return lordsbookVoiceRequest;

  lordsbookVoiceRequest = getLordsbookVoices()
    .then((voices) => {
      lordsbookVoiceCache = { voices, loadedAt: Date.now() };
      return voices;
    })
    .finally(() => {
      lordsbookVoiceRequest = null;
    });
  return lordsbookVoiceRequest;
};

const normalizeLordsbookLanguage = (language) => {
  if (typeof language !== "string") return null;
  const primary = language.trim().toLowerCase().split(/[-_]/)[0];
  return LORDSBOOK_DEFAULT_VOICE_BY_LANGUAGE[primary] ? primary : null;
};

export const resolveLordsbookVoice = (voiceId, language) => {
  const languagePrefix = normalizeLordsbookLanguage(language);
  const mapped = LEGACY_LORDSBOOK_VOICE_ALIASES[voiceId];
  const candidate = mapped ||
    (voiceId && /^[a-z]{2}_[a-z0-9_]+$/i.test(voiceId) ? voiceId : null);
  if (candidate && !/^[ae]m_santa$/i.test(candidate)) {
    const candidateLanguage =
      LORDSBOOK_LANGUAGE_BY_VOICE_PREFIX[candidate.slice(0, 2).toLowerCase()];
    // Keep the explicitly chosen narrator when no language was requested or
    // when it already speaks the requested language. A mismatched narrator
    // would read Scripture in the wrong language, so resolve to that
    // language's default instead of blindly passing the id through.
    if (!languagePrefix || !candidateLanguage || candidateLanguage === languagePrefix) {
      return candidate;
    }
  }
  return (
    (languagePrefix && LORDSBOOK_DEFAULT_VOICE_BY_LANGUAGE[languagePrefix]) ||
    getDefaultLordsbookVoice()
  );
};

// The language actually sent upstream: the client's when present, otherwise
// inferred from the resolved narrator so a request never carries `lang: null`.
export const resolveLordsbookRequestLanguage = (requestedLang, voice) => {
  if (typeof requestedLang === "string" && requestedLang.trim()) {
    return requestedLang.trim();
  }
  if (typeof voice !== "string") return null;
  return LORDSBOOK_LANGUAGE_BY_VOICE_PREFIX[voice.split("_")[0]] || null;
};

export const DEFAULT_EDGE_VOICE = "en-GB-RyanNeural";
export const DEFAULT_TTS_SPEED = 0.75;

// ── Serialized Edge TTS client pool ────────────────────────────────────────
// The msedge-tts library multiplexes concurrent stream requests over one
// WebSocket by requestId, but it DELETES a stream's entry from its map as soon
// as that stream closes. If any late metadata/audio frame arrives afterwards,
// its socket handler throws an uncaught TypeError ("Cannot read properties of
// undefined (reading 'metadata'/'audio')") that crashes the whole process.
//
// We therefore never run two streams on the same socket: every client below is
// held by exactly one synthesis at a time. A dedicated "express" client serves
// high-priority (currently-playing) tracks so the reader never waits for
// background prefetch windows to finish first.
const TIMED_FORMAT = OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3;
const WORK_POOL_SIZE = 2;
const EDGE_SYNTHESIS_TIMEOUT_MS = Math.max(
  5_000,
  Number(process.env.TTS_EDGE_SYNTHESIS_TIMEOUT_MS) || 45_000,
);

// Microsoft's public Edge Read Aloud endpoint throttles aggressively (HTTP
// 429) and occasionally drops the WebSocket handshake (ETIMEDOUT). Retrying
// immediately makes the throttling worse: it burns the pool's sockets and
// spams the logs. After a rate-limit we park Edge for a short cooldown so
// follow-up requests fail fast and the app can fall back to device TTS.
const EDGE_RATE_LIMIT_COOLDOWN_MS = Math.max(
  5_000,
  Number(process.env.TTS_EDGE_RATE_LIMIT_COOLDOWN_MS) || 30_000,
);
let edgeCooldownUntil = 0;

/**
 * Classify an Edge TTS failure into a stable code so callers (and logs) can
 * tell expected upstream throttling/network blips from real bugs instead of
 * printing an opaque stack trace on every retry.
 */
export const classifyEdgeError = (error) => {
  const message = String(error?.message || error || "");
  const cause = error?.cause || {};
  const status = cause?.status ?? cause?.statusCode ?? error?.status;
  if (status === 429 || /\b429\b/.test(message)) {
    return { code: "rate_limited", retryable: true };
  }
  if (
    cause?.code === "ETIMEDOUT" ||
    /ETIMEDOUT|ETIMEOUT|timed out|timeout/i.test(message)
  ) {
    return { code: "timeout", retryable: true };
  }
  if (
    /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up/i.test(
      message,
    ) ||
    /^E[A-Z]+$/.test(String(cause?.code || ""))
  ) {
    return { code: "network", retryable: true };
  }
  if (/Silent audio|Empty audio/i.test(message)) {
    return { code: "silent_audio", retryable: false };
  }
  return { code: "unknown", retryable: false };
};

export const getEdgeCooldown = () => ({
  until: edgeCooldownUntil,
  remainingMs: Math.max(0, edgeCooldownUntil - Date.now()),
});

/** Test-only: clear the rate-limit cooldown between cases. */
export const resetEdgeCooldown = () => {
  edgeCooldownUntil = 0;
};

// Records a failure's classification and opens the cooldown for rate limits.
// Only a *foreground* (high-priority) rate limit parks Edge: a throttled
// background prefetch must never take playback down with it. Prefetch windows
// are re-issued as reading advances, so dropping one is self-healing, whereas
// a cooldown triggered by one turns the next verse into an instant 503 and
// pushes the app onto device TTS mid-chapter.
const noteEdgeFailure = (error, priority = "low") => {
  const info = classifyEdgeError(error);
  if (info.code === "rate_limited" && priority === "high") {
    edgeCooldownUntil = Date.now() + EDGE_RATE_LIMIT_COOLDOWN_MS;
  }
  return info;
};

// Fail fast (HTTP 503) while Edge is cooling down so we stop hammering it.
const assertEdgeNotCoolingDown = () => {
  const remainingMs = edgeCooldownUntil - Date.now();
  if (remainingMs <= 0) return;
  const error = new Error(
    "Speech is temporarily unavailable (Edge TTS rate-limited); please retry shortly",
  );
  error.code = "TTS_EDGE_COOLDOWN";
  error.statusCode = 503;
  error.retryable = true;
  error.retryAfterMs = remainingMs;
  throw error;
};

let _express = null; // { client, busy, voice } — high-priority only
let _workPool = []; // up to WORK_POOL_SIZE background clients
let _queue = []; // { voice, high, job, resolve, reject }
let _dispatching = false;
let _expressConnecting = null; // in-flight connection promise (dedupes races)
let _workConnecting = null;

const setupClient = (client, voice) =>
  client.setMetadata(voice, TIMED_FORMAT, { wordBoundaryEnabled: true });

const closeClient = (entry) => {
  try {
    entry.client.close();
  } catch {}
};

const ensureExpress = async () => {
  if (_express) return;
  if (!_expressConnecting) {
    _expressConnecting = (async () => {
      const client = new MsEdgeTTS();
      await setupClient(client, DEFAULT_EDGE_VOICE);
      if (!_express) {
        _express = { client, busy: false, voice: DEFAULT_EDGE_VOICE };
      } else {
        try {
          client.close();
        } catch {}
      }
    })().finally(() => {
      _expressConnecting = null;
    });
  }
  return _expressConnecting;
};

const ensureWorkPool = async () => {
  while (_workPool.length < WORK_POOL_SIZE) {
    if (!_workConnecting) {
      _workConnecting = (async () => {
        const client = new MsEdgeTTS();
        await setupClient(client, DEFAULT_EDGE_VOICE);
        if (_workPool.length < WORK_POOL_SIZE) {
          _workPool.push({ client, busy: false, voice: DEFAULT_EDGE_VOICE });
        } else {
          try {
            client.close();
          } catch {}
        }
      })().finally(() => {
        _workConnecting = null;
      });
    }
    await _workConnecting;
  }
};

// Point a client at `voice`, closing the old socket first so the library's
// setMetadata reconnect path doesn't leak the previous WebSocket.
const prepEntry = async (entry, voice) => {
  if (entry.voice === voice) return;
  closeClient(entry);
  entry.client = new MsEdgeTTS();
  await setupClient(entry.client, voice);
  entry.voice = voice;
};

const dropEntry = (entry) => {
  const isExpress = entry === _express;
  if (isExpress) {
    _express = null;
  } else {
    const idx = _workPool.indexOf(entry);
    if (idx >= 0) _workPool.splice(idx, 1);
  }
  closeClient(entry);
  // Refill asynchronously so surviving clients keep working while the
  // replacement socket connects in the background.
  void recreateEntry(isExpress);
};

const recreateEntry = async (isExpress) => {
  try {
    if (isExpress) {
      await ensureExpress();
    } else {
      await ensureWorkPool();
    }
    dispatchTimed();
  } catch {
    // Connection refused (or similar) — leave the pool short; the next
    // acquire attempt will retry.
  }
};

const dispatchTimed = () => {
  if (_dispatching) return;
  _dispatching = true;
  void (async () => {
    try {
      while (_queue.length > 0) {
        const highIdx = _queue.findIndex((q) => q.high);
        const lowIdx = _queue.findIndex((q) => !q.high);
        let item = null;
        let entry = null;

        if (highIdx !== -1 && _express && !_express.busy) {
          item = _queue.splice(highIdx, 1)[0];
          entry = _express;
        } else if (lowIdx !== -1) {
          const freeWork = _workPool.find((c) => !c.busy);
          if (freeWork) {
            item = _queue.splice(lowIdx, 1)[0];
            entry = freeWork;
          }
        }

        if (!item || !entry) break;

        entry.busy = true;
        void (async () => {
          try {
            await prepEntry(entry, item.voice);
            item.resolve(await item.job(entry.client));
          } catch (err) {
            // A dead socket must not poison the pool — drop and recreate it.
            dropEntry(entry);
            item.reject(err);
          } finally {
            entry.busy = false;
            dispatchTimed();
          }
        })();
      }
    } finally {
      _dispatching = false;
    }
  })();
};

// Runs `job` on a client configured for `voice`. High-priority jobs go to the
// dedicated express client (never blocked behind prefetch windows).
const acquireTimedClient = async (voice, high, job) => {
  let setupError = null;
  try {
    if (high) {
      await ensureExpress();
    } else {
      await ensureWorkPool();
    }
  } catch (error) {
    setupError = error;
  }

  if (high && !_express) {
    if (setupError) throw setupError;
    throw new Error("No Edge TTS express client available");
  }
  if (!high && _workPool.length === 0) {
    if (setupError) throw setupError;
    throw new Error("No Edge TTS client available");
  }

  return new Promise((resolve, reject) => {
    const item = { voice, high, job, resolve, reject };
    if (high) {
      const idx = _queue.findIndex((q) => !q.high);
      _queue.splice(idx === -1 ? _queue.length : idx, 0, item);
    } else {
      _queue.push(item);
    }
    dispatchTimed();
  });
};

/** Warms up the pool so the first request after boot doesn't pay the socket
 *  connection+handshake cost (~2s). Call once at server startup. */
export const warmUpTTS = async () => {
  try {
    if (getEffectiveTtsProvider() === "lordsbook") {
      await loadLordsbookVoiceIds();
      return;
    }
    await ensureExpress();
    await ensureWorkPool();
  } catch {
    // Best-effort; provider discovery/connections retry on the first request.
  }
};

// ── Helpers ────────────────────────────────────────────────────────────────

const isEdgeVoice = (voiceId) => EDGE_VOICES.some((v) => v.voiceId === voiceId);

// The Edge narrator that best matches a requested voice id: keep the exact
// Edge voice if that is what was asked for, else translate a Kokoro voice back
// to its legacy Edge counterpart so the fallback never swaps narrators.
const edgeVoiceFromRequest = (voiceId) => {
  if (voiceId && isEdgeVoice(voiceId)) return voiceId;
  return LORDSBOOK_TO_LEGACY_VOICES[voiceId] || DEFAULT_EDGE_VOICE;
};

// Normalize a requested language ("ru", "ru-RU", "RU_ru") to the primary
// subtag when Edge has a narrator for it, else null.
const normalizeTtsLanguage = (language) => {
  if (typeof language !== "string") return null;
  const primary = language.trim().toLowerCase().split(/[-_]/)[0];
  if (primary === "tl") return "fil";
  return Object.hasOwn(EDGE_DEFAULT_VOICE_BY_LANGUAGE, primary) ? primary : null;
};

export const hasEdgeVoiceForLanguage = language => Boolean(normalizeTtsLanguage(language));

export const getPronunciationProvider = language =>
  getEffectiveTtsProvider() === "lordsbook" && normalizeTtsLanguage(language) === "en"
    ? "lordsbook"
    : "edge";

const edgeVoiceLanguage = (voiceId) =>
  EDGE_VOICES.find((voice) => voice.voiceId === voiceId)?.language || null;

// The gateway accepts foreign voice IDs but can still apply English phonetics.
// Route both audio endpoints identically, including older saved provider locks.
function narrationLanguage(language, voiceId) {
  return language || edgeVoiceLanguage(voiceId) ||
    LORDSBOOK_LANGUAGE_BY_VOICE_PREFIX[String(voiceId).split("_")[0]] || null;
}

const regionalVoice = (language, female = false) => {
  const tag = String(language).replace("_", "-").toLowerCase();
  if (!tag.includes("-")) return undefined;
  return EDGE_VOICES.find(v => v.voiceId.toLowerCase().startsWith(`${tag}-`) &&
    (!female || v.name.endsWith("(Female)")))?.voiceId;
};

export const defaultEdgeVoiceForLanguage = (language) => {
  const primary = normalizeTtsLanguage(language);
  return (
    regionalVoice(language) || (primary && EDGE_DEFAULT_VOICE_BY_LANGUAGE[primary]) || DEFAULT_EDGE_VOICE
  );
};

// Edge synthesizes silence when the narrator locale does not match the text.
// Keep an explicit voice only when it is already in the requested language;
// otherwise resolve to that language's default narrator (or the app default
// when Edge has no voice for the language at all).
export const resolveEdgeVoiceForLanguage = (voiceId, language) => {
  const primary = normalizeTtsLanguage(language);
  if (!primary) return edgeVoiceFromRequest(voiceId);
  if (isEdgeVoice(voiceId) && edgeVoiceLanguage(voiceId) === primary) {
    return voiceId;
  }
  // Preserve the requested gender when migrating old female narrators.
  if (voiceId?.[1] === "f" && LORDSBOOK_LANGUAGE_BY_VOICE_PREFIX[voiceId.slice(0, 2)] === primary) {
    const regional = regionalVoice(language, true);
    if (regional) return regional;
    const replacement = EDGE_VOICES.find(v => v.language === primary && v.name.endsWith("(Female)"));
    if (replacement) return replacement.voiceId;
  }
  return defaultEdgeVoiceForLanguage(language);
};

// ── Public API ─────────────────────────────────────────────────────────────

// ── Public API ─────────────────────────────────────────────────────────────

export const getStatus = () => ({
  enabled: true,
  provider: getEffectiveTtsProvider(),
  elevenLabsEnabled: false,
});

export const getVoices = async (language) => {
  const primary = normalizeTtsLanguage(language);
  if (typeof language === "string" && language.trim() && primary !== "en") {
    return EDGE_VOICES.filter(voice => voice.language === primary);
  }
  const english = (await getProviderVoices()).filter(voice =>
    voice.language === "en" || isEnglishNarrator(voice.voiceId));
  const voices = english.length ? english : EDGE_VOICES.filter(v => v.language === "en");
  return primary ? voices : [...voices, ...EDGE_VOICES.filter(v => v.language !== "en")];
};

async function getProviderVoices() {
  if (getTtsProvider() === "lordsbook" && lordsbookBreakerOpen()) {
    const now = Date.now();
    if (now - lordsbookLastProbeAt < BREAKER_PROBE_INTERVAL_MS) {
      return EDGE_VOICES;
    }
    lordsbookLastProbeAt = now;
    try {
      // Voice selection is an explicit provider refresh from the app. Bypass
      // the cached list so a recovered upstream can close the breaker early.
      const voiceIds = await getLordsbookVoices();
      lordsbookVoiceCache = { voices: voiceIds, loadedAt: now };
      recordLordsbookSuccess();
      lordsbookBreaker.cooldownUntil = 0;
      console.info("[TTS] Lordsbook recovered; circuit breaker closed");
      return voiceIds.map(formatLordsbookVoice);
    } catch (error) {
      console.warn("[TTS] Lordsbook recovery probe failed:", error.message);
      return EDGE_VOICES;
    }
  }

  if (getEffectiveTtsProvider() === "lordsbook") {
    try {
      const voiceIds = await loadLordsbookVoiceIds();
      return voiceIds.map(formatLordsbookVoice);
    } catch (error) {
      console.warn("[TTS] Lordsbook voice discovery failed:", error.message);
      return EDGE_VOICES;
    }
  }

  return EDGE_VOICES;
}

const transcodeWavToMp3 = (wavBuffer) =>
  new Promise((resolve, reject) => {
    const ffmpeg = spawn(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "wav",
        "-i",
        "pipe:0",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-b:a",
        "48k",
        "-f",
        "mp3",
        "pipe:1",
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const output = [];
    const errors = [];
    let settled = false;
    const timeout = setTimeout(() => {
      ffmpeg.kill("SIGKILL");
      if (!settled) {
        settled = true;
        reject(new Error("TTS audio conversion timed out"));
      }
    }, 30000);

    ffmpeg.stdout.on("data", (chunk) => output.push(chunk));
    ffmpeg.stderr.on("data", (chunk) => errors.push(chunk));
    ffmpeg.on("error", (error) => {
      clearTimeout(timeout);
      if (!settled) {
        settled = true;
        reject(new Error(`Unable to start FFmpeg: ${error.message}`));
      }
    });
    ffmpeg.on("close", (code) => {
      clearTimeout(timeout);
      if (settled) return;
      settled = true;
      const mp3Buffer = Buffer.concat(output);
      if (code !== 0 || mp3Buffer.length < 1_000) {
        const detail = Buffer.concat(errors).toString("utf8").trim();
        reject(
          new Error(
            detail
              ? `TTS audio conversion failed: ${detail}`
              : "TTS audio conversion returned empty audio",
          ),
        );
        return;
      }
      resolve(mp3Buffer);
    });

    ffmpeg.stdin.on("error", () => {});
    ffmpeg.stdin.end(wavBuffer);
  });

// A shared synthesis belongs to all listeners, not just the first HTTP request.
// Release its worker only after the last listener switches voice or stops.
const listenForAudio = async (entry, cacheKey, signal) => {
  entry.listeners++;
  const disconnect = () => {
    if (--entry.listeners || lordsbookSynthesisInFlight.get(cacheKey) !== entry) return;
    lordsbookSynthesisInFlight.delete(cacheKey);
    entry.controller.abort();
    const index = lordsbookQueue.findIndex(item => item.cacheKey === cacheKey);
    if (index >= 0) lordsbookQueue.splice(index, 1)[0].reject(entry.controller.signal.reason);
  };
  signal?.addEventListener("abort", disconnect, { once: true });
  try {
    return await entry.request;
  } finally {
    signal?.removeEventListener("abort", disconnect);
  }
};

const synthesizeLordsbook = async (
  text,
  voiceId,
  speed = DEFAULT_TTS_SPEED,
  priority = "low",
  lang = null,
  signal,
) => {
  signal?.throwIfAborted();
  const voice = resolveLordsbookVoice(voiceId, lang);
  const resolvedLang = resolveLordsbookRequestLanguage(lang, voice);
  const cacheKey = getCacheKey(text, voice, speed, "lordsbook-mp3");
  const cached = getFromCache(cacheKey);
  if (cached) return cached;

  const pending = lordsbookSynthesisInFlight.get(cacheKey);
  if (pending) {
    // A verse requested for playback can already be queued as speculative work.
    if (priority === "high") {
      pending.priority = "high";
      const index = lordsbookQueue.findIndex(item => item.cacheKey === cacheKey && item.priority === "low");
      if (index >= 0) {
        const [item] = lordsbookQueue.splice(index, 1);
        item.priority = "high";
        const firstLow = lordsbookQueue.findIndex(other => other.priority === "low");
        lordsbookQueue.splice(firstLow < 0 ? lordsbookQueue.length : firstLow, 0, item);
      }
    }
    return listenForAudio(pending, cacheKey, signal);
  }
  if (lordsbookBreakerOpen()) {
    throw new Error("Lordsbook TTS breaker is open");
  }

  const entry = { listeners: 0, priority, controller: new AbortController() };
  entry.request = (async () => {
    try {
      // A cached voice switch must not wait for a synthesis worker.
      const redisAudio = await getRedisAudio(cacheKey);
      entry.controller.signal.throwIfAborted();
      if (redisAudio) {
        setInCache(cacheKey, redisAudio);
        return redisAudio;
      }
      const synthesized = await runLordsbookConstrained(async () => {
        if (lordsbookBreakerOpen()) {
          throw new Error("Lordsbook TTS breaker is open");
        }

        // Apply the same sentence-pause compression Edge uses (commas instead
        // of ~1.2s full-stop pauses) so chapter reading keeps a uniform cadence.
        const processedText = transformTextForTTS(text);
        const clampedSpeed = clampLordsbookSpeed(speed);
        // Distinguish narrators in the upstream's text-only cache.
        const upstreamText = `${processedText}${getLordsbookVoiceCacheMarker(voice)}`;

        const {
          audioBuffer: wavBuffer,
          cacheStatus,
          hash,
        } = await synthesizeLordsbookSpeech({
          text: upstreamText,
          signal: entry.controller.signal,
          voice,
          speed: clampedSpeed,
          // Do NOT forward `lang`: the gateway ignores it for synthesis
          // (byte-identical audio with or without it) and its espeak fallback
          // rejects `en` ("language \"en\" is not supported by the espeak
          // backend") during Kokoro hiccups, which forced needless Edge
          // fallbacks. The Kokoro voice prefix already fixes the language;
          // `resolvedLang` is kept for the log line below.
        });
        // Log cache-level visibility so queue depth can be tuned before the
        // breaker trips. `cacheStatus` comes from the upstream TTS cache when
        // the exact same text+voice+speed was served from the provider cache.
        const cacheLog = cacheStatus === "HIT" ? "cache-hit" : "synthesize";
        console.log(
          `[TTS] Lordsbook ${cacheLog} voice=${voice} lang=${resolvedLang} hash=${hash} queue=${lordsbookActive}/${LORDSBOOK_MAX_CONCURRENCY}`,
        );
        return { wavBuffer };
      }, entry.priority, cacheKey);

      // Transcode OUTSIDE the concurrency slot: the upstream worker is free to
      // start the next queued verse while ffmpeg runs locally, which roughly
      // doubles sustained throughput without adding upstream load.
      const mp3Buffer = await transcodeWavToMp3(synthesized.wavBuffer);
      setInCache(cacheKey, mp3Buffer);
      void setRedisAudio(cacheKey, mp3Buffer);
      recordLordsbookSuccess();
      return mp3Buffer;
    } catch (error) {
      if (!entry.controller.signal.aborted && error.message !== "Lordsbook TTS breaker is open") {
        console.warn(
          `[TTS] Lordsbook synthesis error priority=${priority}: ${error.message}`,
        );
        if (priority === "high") {
          recordLordsbookFailure();
          cancelQueuedLordsbookPrefetch(error);
        }
      }
      throw error;
    } finally {
      if (lordsbookSynthesisInFlight.get(cacheKey) === entry) {
        lordsbookSynthesisInFlight.delete(cacheKey);
      }
    }
  })();

  lordsbookSynthesisInFlight.set(cacheKey, entry);
  return listenForAudio(entry, cacheKey, signal);
};

// ── Edge TTS synthesis (serialized client pool) ───────────────────────────

const synthesizeEdge = async (
  text,
  voiceId = DEFAULT_EDGE_VOICE,
  speed = DEFAULT_TTS_SPEED,
  fallbackVoice = DEFAULT_EDGE_VOICE,
  priority = "low",
) => {
  const cacheKey = getCacheKey(text, voiceId, speed, "edge-mp3");
  const cached = getFromCache(cacheKey);
  if (cached) return cached;

  const redisAudio = await getRedisAudio(cacheKey);
  if (redisAudio) {
    setInCache(cacheKey, redisAudio);
    return redisAudio;
  }

  // Edge TTS rate: "+0%" = normal, "+20%" = 1.2x, "-20%" = 0.8x
  const ratePercent = Math.round((speed - 1) * 100);
  const rate =
    ratePercent === 0 ? "+0%" : `${ratePercent > 0 ? "+" : ""}${ratePercent}%`;
  // Compress sentence-boundary pauses before synthesis (see helper comment)
  const transformedText = transformTextForEdge(text, voiceId);

  assertEdgeNotCoolingDown();

  try {
    // Foreground playback must never wait behind prefetch windows: route it to
    // the dedicated express client instead of the shared work pool.
    const buffer = await acquireTimedClient(
      voiceId,
      priority === "high",
      async (tts) => {
        const { audioStream, metadataStream } = tts.toStream(transformedText, {
          rate,
        });
        // Pool sockets have word-boundary metadata enabled; consume the
        // metadata stream so it doesn't buffer data nobody reads.
        metadataStream?.on("data", () => {});

        const chunks = [];
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const error = new Error("Edge TTS synthesis timed out");
            audioStream.destroy(error);
            reject(error);
          }, EDGE_SYNTHESIS_TIMEOUT_MS);
          audioStream.on("data", (d) => chunks.push(d));
          audioStream.on("end", () => {
            clearTimeout(timer);
            resolve();
          });
          audioStream.on("error", (error) => {
            clearTimeout(timer);
            reject(error);
          });
        });

        const buf = Buffer.concat(chunks);
        if (buf.length === 0) {
          throw new Error("Empty audio received from Edge TTS");
        }
        // An MP3 stream that finishes with almost no data is a silent/failed synth
        if (buf.length < 1_000) {
          throw new Error("Silent audio received from Edge TTS");
        }
        return buf;
      },
    );

    setInCache(cacheKey, buffer);
    setRedisAudio(cacheKey, buffer);
    return buffer;
  } catch (err) {
    // The pool drops any broken socket; retry once with the fallback voice.
    const { code, retryable } = noteEdgeFailure(err, priority);
    console.warn(
      `[TTS] Edge TTS failed for voice "${voiceId}" (${code}${
        retryable ? ", retryable" : ""
      }) priority=${priority}: ${err.message}`,
    );

    // A rate limit will reject the fallback voice too — stop immediately.
    if (code === "rate_limited") throw err;

    if (voiceId !== fallbackVoice) {
      console.warn(`[TTS] Retrying with voice "${fallbackVoice}"`);
      return synthesizeEdge(
        text,
        fallbackVoice,
        speed,
        fallbackVoice,
        priority,
      );
    }
    throw err;
  }
};

export const synthesizeWithTimings = async (
  text,
  voiceId = DEFAULT_EDGE_VOICE,
  speed = DEFAULT_TTS_SPEED,
  priority = "low",
  providerLock = null,
  language = null,
  signal,
) => {
  const requestedProvider =
    providerLock === "lordsbook" || providerLock === "edge"
      ? providerLock
      : null;
  language = narrationLanguage(language, voiceId);
  const provider = language && normalizeTtsLanguage(language) !== "en"
    ? "edge" : requestedProvider || getEffectiveTtsProvider();

  if (provider === "lordsbook") {
    if (getTtsProvider() !== "lordsbook") {
      // Requested by a stale client lock but disabled here — degrade to Edge
      // instead of failing every verse.
      warnLordsbookDisabled();
    } else {
      try {
        return {
          audioBuffer: await synthesizeLordsbook(
            text,
            voiceId,
            speed,
            priority,
            language,
            signal,
          ),
          wordOffsetsMs: [],
          provider: "lordsbook",
        };
      } catch (error) {
        signal?.throwIfAborted();
        // Never hold a client-locked Lordsbook request hostage when the
        // breaker is open or the upstream is down: serve Edge for this
        // request and report provider="edge". The app sees the mismatch,
        // self-corrects its locked provider, and reading continues with one
        // coherent narrator instead of stalling on repeated 503s.
        console.warn(
          `[TTS] Lordsbook timed synthesis failed; using Edge fallback: ${error.message}`,
        );
      }
    }
  }

  const primaryVoice = resolveEdgeVoiceForLanguage(voiceId, language);
  const fallbackVoice = ["es", "fr"].includes(edgeVoiceLanguage(primaryVoice))
    ? primaryVoice : defaultEdgeVoiceForLanguage(language);
  const candidates = [...new Set([primaryVoice, fallbackVoice])];
  for (let i = 0; i < candidates.length; i += 1) {
    const edgeVoice = candidates[i];
    try {
      return {
        ...(await synthesizeWithTimingsOnce(text, edgeVoice, speed, priority)),
        provider: "edge",
      };
    } catch (err) {
      const { code } = noteEdgeFailure(err, priority);
      // 429 rejects every voice; the next candidate would fail the same way.
      if (code === "rate_limited" || i === candidates.length - 1) throw err;
      console.warn(
        `[TTS] Timed Edge TTS failed for voice "${edgeVoice}" (${code}):`,
        err.message,
      );
    }
  }
  throw new Error("Timed Edge TTS synthesis failed");
};

const synthesizeWithTimingsOnce = async (
  text,
  edgeVoice,
  speed,
  priority = "low",
) => {
  const cacheKey = getCacheKey(text, edgeVoice, speed, "edge-timings-mp3");

  const mem = getTimingsFromCache(cacheKey);
  if (mem)
    return { audioBuffer: mem.audioBuffer, wordOffsetsMs: mem.wordOffsetsMs };

  const redis = await getRedisTimings(cacheKey);
  if (redis) {
    setTimingsInCache(cacheKey, redis.audioBuffer, redis.wordOffsetsMs);
    return redis;
  }

  assertEdgeNotCoolingDown();

  const ratePercent = Math.round((speed - 1) * 100);
  const rate =
    ratePercent === 0 ? "+0%" : `${ratePercent > 0 ? "+" : ""}${ratePercent}%`;
  // Compress sentence-boundary pauses before synthesis (see helper comment)
  const transformedText = transformTextForEdge(text, edgeVoice);

  const result = await acquireTimedClient(
    edgeVoice,
    priority === "high",
    async (tts) => {
      const { audioStream, metadataStream } = tts.toStream(transformedText, {
        rate,
      });
      const audioChunks = [];
      const wordOffsetsMs = [];
      let audioEnded = false;
      let resolveMeta;
      const metadataDone = new Promise((resolve) => {
        resolveMeta = resolve;
      });

      const audioComplete = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const error = new Error("Edge TTS synthesis timed out");
          audioStream.destroy(error);
          reject(error);
        }, EDGE_SYNTHESIS_TIMEOUT_MS);
        audioStream.on("data", (chunk) => audioChunks.push(chunk));
        audioStream.on("end", () => {
          clearTimeout(timer);
          audioEnded = true;
          resolveMeta(); // metadata stream never emits "end"; stop waiting once audio is done
          resolve();
        });
        audioStream.on("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
      });

      metadataStream?.on("data", (chunk) => {
        if (audioEnded) return;
        try {
          const payload = JSON.parse(chunk.toString());
          for (const item of payload.Metadata || []) {
            if (item.Type === "WordBoundary") {
              wordOffsetsMs.push(item.Data.Offset / 10_000);
            }
          }
        } catch {}
      });
      metadataStream?.on("error", () => resolveMeta());

      await audioComplete;
      await metadataDone;

      const audioBuffer = Buffer.concat(audioChunks);
      if (audioBuffer.length < 1_000)
        throw new Error("Silent audio received from Edge TTS");
      return { audioBuffer, wordOffsetsMs };
    },
  );

  setTimingsInCache(cacheKey, result.audioBuffer, result.wordOffsetsMs);
  setRedisTimings(cacheKey, result.audioBuffer, result.wordOffsetsMs);
  return result;
};

// ── Main synthesize ────────────────────────────────────────────────────────

export const synthesize = async (
  text,
  voiceId,
  speed = DEFAULT_TTS_SPEED,
  providerLock = null,
  language = null,
  priority = "high",
) => {
  const requestedProvider =
    providerLock === "lordsbook" || providerLock === "edge"
      ? providerLock
      : null;
  language = narrationLanguage(language, voiceId);
  const provider = language && normalizeTtsLanguage(language) !== "en"
    ? "edge" : requestedProvider || getEffectiveTtsProvider();
  if (provider === "lordsbook") {
    if (getTtsProvider() !== "lordsbook") {
      // Stale client lock — degrade to Edge rather than failing the request.
      warnLordsbookDisabled();
    } else {
      try {
        return {
          audioBuffer: await synthesizeLordsbook(
            text,
            voiceId,
            speed,
            priority,
            language,
          ),
          provider: "lordsbook",
        };
      } catch (error) {
        // Same reasoning as synthesizeWithTimings: degrade to Edge instead of
        // failing a client-locked request while the breaker is open.
        console.warn(
          `[TTS] Lordsbook synthesis failed; using Edge fallback: ${error.message}`,
        );
      }
    }
  }

  const edgeVoice = resolveEdgeVoiceForLanguage(voiceId, language);
  return {
    audioBuffer: await synthesizeEdge(
      text,
      edgeVoice,
      speed,
      ["es", "fr"].includes(edgeVoiceLanguage(edgeVoice)) ? edgeVoice : defaultEdgeVoiceForLanguage(language),
      priority,
    ),
    provider: "edge",
  };
};

jest.mock("msedge-tts", () => {
  const { PassThrough, Readable } = jest.requireActual("stream");
  class FakeMsEdgeTTS {
    setMetadata() {}
    close() {}
    toStream(text) {
      if (text === "stalled stream") {
        return {
          audioStream: new PassThrough(),
          metadataStream: Readable.from([]),
        };
      }
      if (text === "rate limited") {
        const error = new Error(
          "Edge TTS WebSocket error: Unexpected server response: 429",
        );
        error.cause = { status: 429 };
        throw error;
      }
      return {
        audioStream: Readable.from([Buffer.alloc(2000, 1)]),
        metadataStream: Readable.from([]),
      };
    }
  }
  return {
    MsEdgeTTS: FakeMsEdgeTTS,
    OUTPUT_FORMAT: { AUDIO_24KHZ_48KBITRATE_MONO_MP3: "mp3" },
  };
});

import {
  getVoices,
  getStatus,
  DEFAULT_EDGE_VOICE,
  DEFAULT_TTS_SPEED,
  buildEdgeSynthUrl,
  synthesize,
  synthesizeWithTimings,
  resetLordsbookBreaker,
  resolveEdgeVoiceForLanguage,
  getPronunciationProvider,
  defaultEdgeVoiceForLanguage,
  classifyEdgeError,
  getEdgeCooldown,
  resetEdgeCooldown,
  resolveLordsbookRequestLanguage,
  resolveLordsbookVoice,
  LORDSBOOK_DEFAULT_VOICE_BY_LANGUAGE,
  getLordsbookVoiceCacheMarker,
} from "./service.js";
import { speak } from "./controller.js";

// Source of truth: the gateway's `GET /voices` response. Any voice mapped for a
// language MUST exist here, otherwise the provider answers 500
// "Voice … not found in available voices" and every verse silently drops to
// Edge (a different narrator). Keep this list in sync with the upstream.
const UPSTREAM_KOKORO_VOICES = new Set([
  "af_alloy", "af_aoede", "af_bella", "af_heart", "af_jessica", "af_kore",
  "af_nicole", "af_nova", "af_river", "af_sarah", "af_sky", "am_adam",
  "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx",
  "am_puck", "am_santa", "bf_alice", "bf_emma", "bf_isabella", "bf_lily",
  "bm_daniel", "bm_fable", "bm_george", "bm_lewis", "ef_dora", "em_alex",
  "em_santa", "ff_siwis", "hf_alpha", "hf_beta", "hm_omega", "hm_psi",
  "if_sara", "im_nicola", "jf_alpha", "jf_gongitsune", "jf_nezumi",
  "jf_tebukuro", "jm_kumo", "pf_dora", "pm_alex", "pm_santa", "zf_xiaobei",
  "zf_xiaoni", "zf_xiaoxiao", "zf_xiaoyi", "zm_yunjian", "zm_yunxi",
  "zm_yunxia", "zm_yunyang",
]);

describe("Lordsbook per-language voices", () => {
  test("every mapped voice exists on the upstream gateway", () => {
    for (const [key, voice] of Object.entries(
      LORDSBOOK_DEFAULT_VOICE_BY_LANGUAGE,
    )) {
      expect({ key, voice, exists: UPSTREAM_KOKORO_VOICES.has(voice) }).toEqual({
        key,
        voice,
        exists: true,
      });
    }
  });

  test("does not leak Edge voice ids into the Lordsbook map", () => {
    for (const voice of Object.values(LORDSBOOK_DEFAULT_VOICE_BY_LANGUAGE)) {
      expect(voice).toMatch(/^[a-z]{2}_[a-z0-9]+$/);
    }
  });

  test("uses a narrator that speaks the requested language", () => {
    expect(resolveLordsbookVoice("bm_george", "es")).toBe("em_alex");
    expect(resolveLordsbookVoice("bm_george", "fr")).toBe("ff_siwis");
    expect(resolveLordsbookVoice("en-GB-RyanNeural", "hi")).toBe("hm_omega");
    expect(resolveLordsbookVoice("bm_george", "en")).toBe("bm_george");
    expect(resolveLordsbookVoice("em_alex", "es")).toBe("em_alex");
    expect(resolveLordsbookVoice("bm_george")).toBe("bm_george");
  });
});

describe("TTS voice defaults", () => {
  const originalProvider = process.env.TTS_PROVIDER;
  const originalTtsEnable = process.env.LORDSBOOK_TTS_ENABLE;

  beforeEach(() => {
    process.env.TTS_PROVIDER = "edge";
    process.env.LORDSBOOK_TTS_ENABLE = "false";
    resetLordsbookBreaker();
    resetEdgeCooldown();
  });

  afterAll(() => {
    if (originalProvider === undefined) delete process.env.TTS_PROVIDER;
    else process.env.TTS_PROVIDER = originalProvider;
    if (originalTtsEnable === undefined)
      delete process.env.LORDSBOOK_TTS_ENABLE;
    else process.env.LORDSBOOK_TTS_ENABLE = originalTtsEnable;
  });

  test("Ryan is the app default voice", () => {
    expect(DEFAULT_EDGE_VOICE).toBe("en-GB-RyanNeural");
  });

  test("backend narration defaults to 0.75 speed", () => {
    expect(DEFAULT_TTS_SPEED).toBe(0.75);
  });

  test("getVoices returns Ryan first so client fallbacks land on it", async () => {
    const voices = await getVoices();
    expect(voices.length).toBeGreaterThan(0);
    expect(voices[0].voiceId).toBe("en-GB-RyanNeural");
    expect(voices[0].name).toContain("Ryan");
    expect(voices.some((v) => v.voiceId === "en-GB-RyanNeural")).toBe(true);
  });

  test("getVoices exposes multilingual Edge narrators", async () => {
    const voices = await getVoices();
    const ru = voices.find((v) => v.voiceId === "ru-RU-DmitryNeural");
    expect(ru).toBeDefined();
    expect(ru.language).toBe("ru");
  });

  test("a Korean voice catalogue contains only Korean narrators with Lordsbook enabled", async () => {
    process.env.TTS_PROVIDER = "lordsbook";
    process.env.LORDSBOOK_TTS_ENABLE = "true";
    const voices = await getVoices("ko-KR");
    expect(voices.map(voice => voice.voiceId)).toEqual(["ko-KR-InJoonNeural", "ko-KR-SunHiNeural"]);
    expect(voices.every(voice => voice.source === "edge" && voice.language === "ko")).toBe(true);
    expect(await getVoices("zz")).toEqual([]);
  });

  test.each([
    ["es-MX", "ef_dora", "es-MX-DaliaNeural"],
    ["es-CO", "bm_george", "es-CO-GonzaloNeural"],
    ["es", "es-AR-ElenaNeural", "es-AR-ElenaNeural"],
    ["fr-CA", "ff_siwis", "fr-CA-SylvieNeural"],
    ["fr", "ff_siwis", "fr-FR-DeniseNeural"],
    ["pt", "pf_dora", "pt-BR-FranciscaNeural"],
    ["ja", "jf_alpha", "ja-JP-NanamiNeural"],
    ["tl", "bm_george", "fil-PH-AngeloNeural"],
  ])("uses matching voices despite stale provider locks for %s", async (language, stale, expected) => {
    process.env.LORDSBOOK_TTS_ENABLE = "true";
    const voices = await getVoices(language);
    expect(voices.map(v => v.voiceId)).toContain(expected);
    expect(voices.every(v => v.source === "edge" && v.language === voices[0].language)).toBe(true);
    expect(resolveEdgeVoiceForLanguage(stale, language)).toBe(expected);
    const audio = await synthesize("sample", stale, 1, "lordsbook", language);
    const timed = await synthesizeWithTimings("sample", stale, 1, "high", "lordsbook", language);
    expect([audio.provider, timed.provider]).toEqual(["edge", "edge"]);
  });

  test("resolves a language-appropriate Edge voice so non-English text is not silent", () => {
    // A stale English narrator must not be used for Cyrillic text.
    expect(resolveEdgeVoiceForLanguage("en-US-ChristopherNeural", "ru")).toBe(
      "ru-RU-DmitryNeural",
    );
    // An explicit voice already in the requested language is preserved.
    expect(resolveEdgeVoiceForLanguage("ru-RU-SvetlanaNeural", "ru")).toBe(
      "ru-RU-SvetlanaNeural",
    );
    expect(resolveEdgeVoiceForLanguage("en-GB-RyanNeural", "en")).toBe(
      "en-GB-RyanNeural",
    );
    // Accepts region-tagged codes.
    expect(resolveEdgeVoiceForLanguage("en-GB-RyanNeural", "ru-RU")).toBe(
      "ru-RU-DmitryNeural",
    );
    // No language (or an unsupported one) keeps the old resolution behavior.
    expect(resolveEdgeVoiceForLanguage("en-GB-RyanNeural", null)).toBe(
      "en-GB-RyanNeural",
    );
    expect(resolveEdgeVoiceForLanguage("en-GB-RyanNeural", "xx")).toBe(
      "en-GB-RyanNeural",
    );
  });

  test("defaultEdgeVoiceForLanguage maps supported languages", () => {
    expect(defaultEdgeVoiceForLanguage("ru")).toBe("ru-RU-DmitryNeural");
    expect(defaultEdgeVoiceForLanguage("hi")).toBe("hi-IN-MadhurNeural");
    expect(resolveEdgeVoiceForLanguage(DEFAULT_EDGE_VOICE, "he")).toBe("he-IL-AvriNeural");
    expect(resolveEdgeVoiceForLanguage("he-IL-HilaNeural", "he-IL")).toBe("he-IL-HilaNeural");
    expect(resolveEdgeVoiceForLanguage(DEFAULT_EDGE_VOICE, "el")).toBe("el-GR-NestorasNeural");
    expect(defaultEdgeVoiceForLanguage("xx")).toBe(DEFAULT_EDGE_VOICE);
    expect(defaultEdgeVoiceForLanguage(null)).toBe(DEFAULT_EDGE_VOICE);
  });

  test("pronunciation rejects a language with no matching voice", async () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await speak({ body: { text: "Shalom", lang: "xx", requireLanguage: true } }, res);
    expect(res.status).toHaveBeenCalledWith(422);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ returnMessage: "No voice available for this language" }));
  });

  test("pronunciation uses the configured reader provider only if it speaks the word's language", () => {
    expect(getPronunciationProvider("en")).toBe("edge");
    process.env.TTS_PROVIDER = "lordsbook";
    process.env.LORDSBOOK_TTS_ENABLE = "true";
    expect(getPronunciationProvider("en-GB")).toBe("lordsbook");
    expect(getPronunciationProvider("fr")).toBe("edge");
    expect(getPronunciationProvider("el")).toBe("edge");
    expect(getPronunciationProvider("he")).toBe("edge");
  });

  test("returns upstream throttling as HTTP 429 for pronunciation", async () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await speak({ body: { text: "rate limited", lang: "en", requireLanguage: true } }, res);
    expect(res.status).toHaveBeenCalledWith(429);
  });

  test("getStatus reports TTS enabled", () => {
    const status = getStatus();
    expect(status.enabled).toBe(true);
    expect(status.provider).toBe("edge");
  });

  test("uses Microsoft's current Edge synthesis endpoint", async () => {
    const url = new URL(await buildEdgeSynthUrl());

    expect(url.host).toBe("api.msedgeservices.com");
    expect(url.searchParams.has("Ocp-Apim-Subscription-Key")).toBe(true);
    expect(url.searchParams.has("TrustedClientToken")).toBe(false);
    expect(url.searchParams.get("Sec-MS-GEC")).toMatch(/^[A-F0-9]{64}$/);
  });

  test("disabled Lordsbook flag keeps Edge even when legacy provider says Lordsbook", () => {
    process.env.TTS_PROVIDER = "lordsbook";
    expect(getStatus().provider).toBe("edge");
  });

  test("classifies Edge failures into stable, actionable codes", () => {
    const rateLimited = new Error(
      "Edge TTS WebSocket error: Unexpected server response: 429",
    );
    rateLimited.cause = { status: 429 };
    expect(classifyEdgeError(rateLimited)).toEqual({
      code: "rate_limited",
      retryable: true,
    });

    const timedOut = new Error("Edge TTS WebSocket error: (code=ETIMEDOUT)");
    timedOut.cause = { code: "ETIMEDOUT" };
    expect(classifyEdgeError(timedOut)).toEqual({
      code: "timeout",
      retryable: true,
    });

    expect(
      classifyEdgeError(new Error("Silent audio received from Edge TTS")),
    ).toEqual({ code: "silent_audio", retryable: false });
  });

  test("a rate limit opens a cooldown so Edge is not hammered", async () => {
    await expect(
      synthesizeWithTimings(
        "rate limited",
        DEFAULT_EDGE_VOICE,
        DEFAULT_TTS_SPEED,
        "high",
        "edge",
      ),
    ).rejects.toMatchObject({ cause: { status: 429 } });

    expect(getEdgeCooldown().remainingMs).toBeGreaterThan(0);

    // A follow-up request fails fast (503) instead of retrying the endpoint.
    await expect(
      synthesizeWithTimings(
        "In the beginning",
        DEFAULT_EDGE_VOICE,
        DEFAULT_TTS_SPEED,
        "high",
        "edge",
      ),
    ).rejects.toMatchObject({ code: "TTS_EDGE_COOLDOWN", statusCode: 503 });
  });

  test("cached audio is still served while Edge is cooling down", async () => {
    // Populate the cache, then trip the cooldown; the cached track must play.
    const first = await synthesizeWithTimings(
      "cached verse",
      DEFAULT_EDGE_VOICE,
      DEFAULT_TTS_SPEED,
      "high",
      "edge",
    );
    expect(first.audioBuffer.length).toBeGreaterThanOrEqual(1_000);

    await expect(
      synthesizeWithTimings(
        "rate limited",
        DEFAULT_EDGE_VOICE,
        DEFAULT_TTS_SPEED,
        "high",
        "edge",
      ),
    ).rejects.toMatchObject({ cause: { status: 429 } });

    await expect(
      synthesizeWithTimings(
        "cached verse",
        DEFAULT_EDGE_VOICE,
        DEFAULT_TTS_SPEED,
        "high",
        "edge",
      ),
    ).resolves.toMatchObject({ provider: "edge" });
  });

  test("timed synthesis reports the provider used", async () => {
    const result = await synthesizeWithTimings(
      "In the beginning",
      DEFAULT_EDGE_VOICE,
      DEFAULT_TTS_SPEED,
      "high",
      "edge",
    );

    expect(result.provider).toBe("edge");
    expect(result.audioBuffer.length).toBeGreaterThanOrEqual(1_000);
  });

  test("a locked but disabled Lordsbook provider degrades to Edge", async () => {
    const result = await synthesizeWithTimings(
      "In the beginning",
      "af_alloy",
      DEFAULT_TTS_SPEED,
      "high",
      "lordsbook",
    );
    expect(result.provider).toBe("edge");
    expect(result.audioBuffer.length).toBeGreaterThanOrEqual(1_000);
  });

  test("timed synthesis rejects a stalled Edge stream", async () => {
    jest.useFakeTimers();
    try {
      const synthesis = synthesizeWithTimings(
        "stalled stream",
        DEFAULT_EDGE_VOICE,
        DEFAULT_TTS_SPEED,
        "high",
        "edge",
      );
      const rejection = expect(synthesis).rejects.toThrow(
        "Edge TTS synthesis timed out",
      );
      await jest.advanceTimersByTimeAsync(45_000);
      await rejection;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("Lordsbook request language", () => {
  test("keeps an explicit client language", () => {
    expect(resolveLordsbookRequestLanguage("de", "bm_george")).toBe("de");
    expect(resolveLordsbookRequestLanguage("  hi  ", "bm_george")).toBe("hi");
  });

  test("derives the language from the narrator when the client omits it", () => {
    // Older app builds and the web player post no `lang`; the voice prefix
    // already fixes the language, so the synthesis log/upstream must not see
    // `null`.
    expect(resolveLordsbookRequestLanguage(null, "bm_george")).toBe("en");
    expect(resolveLordsbookRequestLanguage(undefined, "fm_louis")).toBe("fr");
    expect(resolveLordsbookRequestLanguage("", "hm_arjun")).toBe("hi");
    expect(resolveLordsbookRequestLanguage(null, "zm_yunyang")).toBe("zh");
  });

  test("returns null only when neither the client nor the voice identifies a language", () => {
    expect(resolveLordsbookRequestLanguage(null, "unknown_voice")).toBeNull();
    expect(resolveLordsbookRequestLanguage(null, null)).toBeNull();
  });
});

describe("Lordsbook voice discovery", () => {
  const originalProvider = process.env.TTS_PROVIDER;
  const originalTtsEnable = process.env.LORDSBOOK_TTS_ENABLE;
  const originalApiKey = process.env.LORDSBOOK_API_KEY;
  const originalFetch = global.fetch;

  afterEach(() => {
    if (originalProvider === undefined) delete process.env.TTS_PROVIDER;
    else process.env.TTS_PROVIDER = originalProvider;
    if (originalTtsEnable === undefined)
      delete process.env.LORDSBOOK_TTS_ENABLE;
    else process.env.LORDSBOOK_TTS_ENABLE = originalTtsEnable;
    if (originalApiKey === undefined) delete process.env.LORDSBOOK_API_KEY;
    else process.env.LORDSBOOK_API_KEY = originalApiKey;
    global.fetch = originalFetch;
  });

  test("keeps English gateway narrators and uses locale-specific voices elsewhere", async () => {
    // The enable flag is authoritative even when the legacy provider value
    // still says Edge.
    process.env.TTS_PROVIDER = "edge";
    process.env.LORDSBOOK_TTS_ENABLE = "true";
    process.env.LORDSBOOK_API_KEY = "test-key";
    const upstreamVoices = [
      "af_alloy",
      "am_adam",
      "bf_emma",
      "am_santa",
      "em_santa",
      "ef_dora",
      "jm_kumo",
      "zf_xiaobei",
    ];
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue({
        data: { voices: upstreamVoices },
        statusCode: 200,
        message: "Voices retrieved",
        success: true,
      }),
    });

    const voices = await getVoices();

    expect(getStatus().provider).toBe("lordsbook");
    expect(voices.filter(v => v.source === "api").map(v => v.voiceId)).toEqual(["af_alloy", "am_adam", "bf_emma"]);
    expect(voices.some(v => /santa|dora/i.test(v.name))).toBe(false);
    expect(voices.some(v => v.voiceId === "es-ES-ElviraNeural")).toBe(true);
    expect(global.fetch).toHaveBeenCalledWith(
      "https://translate-api.lordsbook.com/voices",
      expect.objectContaining({
        headers: expect.objectContaining({ "X-API-Key": "test-key" }),
      }),
    );
  });
});

describe("Lordsbook TTS breaker", () => {
  const originalProvider = process.env.TTS_PROVIDER;
  const originalTtsEnable = process.env.LORDSBOOK_TTS_ENABLE;
  const originalRetries = process.env.LORDSBOOK_RETRY_ATTEMPTS;
  const originalApiKey = process.env.LORDSBOOK_API_KEY;
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.TTS_PROVIDER = "lordsbook";
    process.env.LORDSBOOK_TTS_ENABLE = "true";
    process.env.LORDSBOOK_RETRY_ATTEMPTS = "1";
    process.env.LORDSBOOK_API_KEY = "test-key";
    resetLordsbookBreaker();
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      json: async () => ({ message: "Upstream service unavailable" }),
    });
  });

  afterEach(() => {
    if (originalProvider === undefined) delete process.env.TTS_PROVIDER;
    else process.env.TTS_PROVIDER = originalProvider;
    if (originalTtsEnable === undefined)
      delete process.env.LORDSBOOK_TTS_ENABLE;
    else process.env.LORDSBOOK_TTS_ENABLE = originalTtsEnable;
    if (originalRetries === undefined)
      delete process.env.LORDSBOOK_RETRY_ATTEMPTS;
    else process.env.LORDSBOOK_RETRY_ATTEMPTS = originalRetries;
    if (originalApiKey === undefined) delete process.env.LORDSBOOK_API_KEY;
    else process.env.LORDSBOOK_API_KEY = originalApiKey;
    resetLordsbookBreaker();
    global.fetch = originalFetch;
  });

  test("a voice switch frees the worker only after the last listener disconnects", async () => {
    let started;
    const running = new Promise(resolve => { started = resolve; });
    global.fetch = jest.fn((_url, { signal }) => new Promise((_resolve, reject) => {
      started(signal);
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
    const first = new AbortController();
    const second = new AbortController();
    const listen = client => synthesizeWithTimings(
      "shared narrator clip", "bm_george", 1, "low", "lordsbook", "en", client.signal,
    );
    const results = Promise.allSettled([listen(first), listen(second)]);
    const upstream = await running;
    first.abort();
    expect(upstream.aborted).toBe(false);
    second.abort();
    expect(upstream.aborted).toBe(true);
    expect((await results).map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(getStatus().provider).toBe("lordsbook");
  });

  test("getVoices returns Kokoro voices while the breaker is healthy", async () => {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue({
        data: { voices: ["af_alloy", "bm_george"] },
        statusCode: 200,
        message: "Voices retrieved",
        success: true,
      }),
    });
    const voices = await getVoices("en");
    expect(voices.length).toBeGreaterThan(0);
    expect(voices.some((voice) => voice.source === "api")).toBe(true);
    expect(voices.some((voice) => voice.source === "edge")).toBe(false);
  });

  test("timed synthesis degrades a locked provider to Edge instead of failing", async () => {
    // A client that locked Lordsbook must keep reading when the upstream
    // fails: the response carries provider="edge" so the app can self-correct
    // its provider lock instead of retrying the same verse forever.
    const locked = await synthesizeWithTimings(
      "locked provider verse",
      "bm_george",
      1.0,
      "high",
      "lordsbook",
    );
    expect(locked.provider).toBe("edge");
    expect(locked.audioBuffer.length).toBeGreaterThanOrEqual(1_000);

    const fallback = await synthesizeWithTimings(
      "unlocked provider verse",
      "bm_george",
      1.0,
      "high",
    );
    expect(fallback.provider).toBe("edge");
    expect(fallback.audioBuffer.length).toBeGreaterThanOrEqual(1_000);
  });

  test("opens the circuit after repeated failures and stops calling the upstream", async () => {
    for (let i = 0; i < 5; i += 1) {
      await synthesize(`breaker verse ${i}`, "bm_george", 1.0);
    }
    const callsAfterFive = global.fetch.mock.calls.length;

    // The sixth request must short-circuit (breaker open → Edge fallback)
    // without a fresh upstream call.
    await synthesize("breaker verse done", "bm_george", 1.0);
    expect(global.fetch.mock.calls.length).toBe(callsAfterFive);
  }, 30000);

  test("getVoices returns Edge voices while the breaker is open even if the upstream recovers", async () => {
    for (let i = 0; i < 5; i += 1) {
      await synthesize(`breaker voices ${i}`, "bm_george", 1.0);
    }

    // If the upstream comes back healthy, the voice list must STAY on Edge
    // until the breaker recovers — otherwise the app would highlight a Kokoro
    // narrator while audio is still synthesized by Edge, making the reading
    // voice alternate per verse.
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue({
        data: { voices: ["af_alloy", "bm_george"] },
        statusCode: 200,
        message: "Voices retrieved",
        success: true,
      }),
    });

    const voices = await getVoices();
    expect(voices.some((voice) => voice.source === "api")).toBe(false);
    expect(voices.every((voice) => voice.source === "edge")).toBe(true);
    expect(voices[0].voiceId).toBe("en-GB-RyanNeural");
  }, 30000);

  test("a voice refresh closes the breaker after the recovery probe interval", async () => {
    const now = jest.spyOn(Date, "now");
    now.mockReturnValue(1_000_000);
    for (let i = 0; i < 3; i += 1) {
      await synthesize(`recovery probe ${i}`, "bm_george", 1.0);
    }

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue({
        data: { voices: ["af_alloy", "bm_george"] },
        statusCode: 200,
        message: "Voices retrieved",
        success: true,
      }),
    });
    now.mockReturnValue(1_016_000);

    const voices = await getVoices("en");
    expect(voices.every((voice) => voice.source === "api")).toBe(true);
    expect(voices.map((voice) => voice.voiceId)).toEqual([
      "af_alloy",
      "bm_george",
    ]);
    now.mockRestore();
  }, 30000);
});

describe("getLordsbookVoiceCacheMarker", () => {
  it("is stable per voice and distinct across voices", () => {
    const bella = getLordsbookVoiceCacheMarker("af_bella");
    const heart = getLordsbookVoiceCacheMarker("af_heart");
    expect(getLordsbookVoiceCacheMarker("af_bella")).toBe(bella);
    expect(heart).not.toBe(bella);
  });

  it("uses only silent zero-width characters", () => {
    expect(getLordsbookVoiceCacheMarker("am_adam")).toMatch(/^[\u200B\u200C]+$/);
  });
});

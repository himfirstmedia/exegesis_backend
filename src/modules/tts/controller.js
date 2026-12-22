import * as ttsService from "./service.js";
import { formatApiResponse } from "../../utils/helpers.js";

export const speak = async (req, res) => {
  try {
    const { text, voiceId, speed, provider, lang, language, requireLanguage } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json(formatApiResponse({ status: 400, message: "Text is required" }));
    }
    const requestedLanguage = lang || language;
    if ((requireLanguage === true || req.body.strictNarrationLanguage === true) && !ttsService.hasEdgeVoiceForLanguage(requestedLanguage)) {
      return res.status(422).json(formatApiResponse({ status: 422, message: "No voice available for this language" }));
    }
    // Clamp speed so the client cannot request garbled (>2x) or unusable
    // (<0.5x) playback; Lordsbook clamps on the way through, but guard at the
    // edge too so Edge and any future provider are protected.
    const clampedSpeed = Math.min(2.0, Math.max(0.5, Number(speed) || 1));
    const pronunciationProvider = requireLanguage === true ? ttsService.getPronunciationProvider(requestedLanguage) : null;
    const result = await ttsService.synthesize(
      text,
      pronunciationProvider === "lordsbook" && /^en(?:[-_]|$)/i.test(requestedLanguage.trim()) ? "bm_george" : voiceId,
      clampedSpeed,
      pronunciationProvider || provider,
      requestedLanguage,
      requireLanguage === true && req.body.priority === "low" ? "low" : "high",
    );
    const audioBuffer = Buffer.isBuffer(result) ? result : result.audioBuffer;
    res.set({
      "Content-Type": "audio/mpeg",
      "Content-Length": audioBuffer.length,
      "X-TTS-Provider": result.provider || provider || "unknown",
    });
    res.send(audioBuffer);
  } catch (error) {
    const status = error?.statusCode || (ttsService.classifyEdgeError(error).code === "rate_limited" ? 429 : 500);
    console.warn(
      `[TTS] speak failed (${error?.code || "error"}): ${error.message}`,
    );
    return res.status(status).json(formatApiResponse({ status, message: "TTS synthesis failed: " + error.message }));
  }
};

export const speakWithTimings = async (req, res) => {
  const client = new AbortController();
  const disconnect = () => client.abort();
  res.once("close", disconnect);
  try {
    const { text, voiceId, speed } = req.body;
    if (!text || !text.trim()) {
      return res.status(400).json(formatApiResponse({ status: 400, message: "Text is required" }));
    }
    const language = req.body.lang || req.body.language;
    if (req.body.strictNarrationLanguage === true && !ttsService.hasEdgeVoiceForLanguage(language)) {
      return res.status(422).json(formatApiResponse({ status: 422, message: "No voice available for this language" }));
    }
    // Clamp speed the same way as `speak` so playback never runs at garbled
    // rates, regardless of which provider serves the track.
    const clampedSpeed = Math.min(2.0, Math.max(0.5, Number(speed) || 1));
    const result = await ttsService.synthesizeWithTimings(
      text,
      voiceId,
      clampedSpeed,
      req.body.priority === "high" ? "high" : "low",
      req.body.provider,
      language,
      client.signal,
    );
    if (client.signal.aborted) return;
    return res.status(200).json({
      audioBase64: result.audioBuffer.toString("base64"),
      wordOffsetsMs: result.wordOffsetsMs,
      provider: result.provider,
    });
  } catch (error) {
    if (client.signal.aborted) return;
    // Silence / failed conversion for Lordsbook, Edge rate-limits and network
    // timeouts are all retryable: surface 503 so the client falls back to
    // device TTS instead of treating the audio as permanently broken.
    const isRetryable =
      error?.statusCode === 503 ||
      /silent|empty audio|conversion failed|timeout/i.test(error.message);
    const status = ttsService.classifyEdgeError(error).code === "rate_limited" ? 429 : isRetryable
      ? 503
      : error?.statusCode || (req.body.provider ? 503 : 500);
    console.warn(
      `[TTS] timed speak failed (${error?.code || "error"}): ${error.message}`,
    );
    return res.status(status).json(formatApiResponse({ status, message: "Timed TTS synthesis failed: " + error.message }));
  } finally {
    res.off("close", disconnect);
  }
};

export const getVoices = async (req, res) => {
  try {
    const voices = await ttsService.getVoices(req.query?.language);
    return res.status(200).json(formatApiResponse({ status: 200, message: "Voices fetched", data: voices }));
  } catch (error) {
    console.error("TTS voices error:", error);
    return res.status(500).json(formatApiResponse({ status: 500, message: "Failed to fetch voices: " + error.message }));
  }
};

export const getStatus = async (req, res) => {
  try {
    const status = ttsService.getStatus();
    return res.status(200).json(formatApiResponse({ status: 200, message: "TTS status", data: status }));
  } catch (error) {
    console.error("TTS status error:", error);
    return res.status(500).json(formatApiResponse({ status: 500, message: "Failed to get TTS status: " + error.message }));
  }
};

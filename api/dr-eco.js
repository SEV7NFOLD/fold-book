"use strict";

const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
const MAX_REQUEST_BYTES = 24 * 1024;
// Chat messages may include photos, scanned pages, or one short voice note.
// Media has its own size cap; text keeps the 24 KB limit.
const MAX_IMAGE_BASE64 = 1_400_000;
const MAX_AUDIO_BASE64 = 1_400_000;
const MAX_BODY_BYTES = MAX_REQUEST_BYTES + MAX_IMAGE_BASE64 + MAX_AUDIO_BASE64 + 4096;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const AUDIO_TYPES = new Set(["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/mpeg", "audio/mp3", "audio/aac", "audio/m4a", "audio/opus"]);
// A scanned PDF goes in as a few page images. MAX_IMAGE_BASE64 is the total across all of them.
const MAX_IMAGES = 3;
const REQUEST_TIMEOUT_MS = 30000;

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(payload);
}

async function readBody(request) {
  if (request.body !== undefined) {
    if (typeof request.body === "string") {
      const size = Buffer.byteLength(request.body);
      // Only a request carrying a photo may go past the 24 KB text limit.
      if (size > MAX_BODY_BYTES || (size > MAX_REQUEST_BYTES && !request.body.includes('"inlineData"'))) {
        throw new RangeError("Request body is too large.");
      }
      return JSON.parse(request.body);
    }
    return request.body;
  }

  const chunks = [];
  let byteLength = 0;
  for await (const chunk of request) {
    byteLength += chunk.length;
    if (byteLength > MAX_BODY_BYTES) throw new RangeError("Request body is too large.");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (byteLength > MAX_REQUEST_BYTES && !text.includes('"inlineData"')) throw new RangeError("Request body is too large.");
  return JSON.parse(text);
}

// Natural-sounding "Listen" playback: Gemini text-to-speech with the same voices as
// Dr. Eco's live calls. Lives in this function because the Vercel Hobby plan allows
// only 12 serverless functions and FoldBook already uses all of them.
const TTS_MODEL = ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"].includes(process.env.GEMINI_TTS_MODEL)
  ? process.env.GEMINI_TTS_MODEL : "gemini-3.8-flash-lite-tts";
const TTS_VOICES = new Set(["Orus", "Kore", "Aoede", "Leda", "Puck", "Charon", "Fenrir", "Zephyr"]);
const TTS_MAX_CHARS = 2400;
// An older Nigerian lecturer talking to one student: natural educated Nigerian English,
// unhurried and warm. Not an advert, a radio presenter or a comedy accent.
const TTS_STYLE = "the warm, unhurried voice of an older Nigerian man, a respected Economics professor at a Nigerian university, speaking educated Nigerian English with a natural Nigerian accent; calm, fatherly and slightly deep, at an easy talking pace, like explaining to one student in his office; not an advert, announcer, radio presenter or comedian, and not exaggerated";
const TTS_TIMEOUT_MS = 45000;

function isTtsPayload(payload) {
  return Boolean(payload && typeof payload === "object" && payload.mode === "tts");
}

function cleanSpeechText(text) {
  return String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_#>`]+/g, "")
    .replace(/\[(.*?)\]\((.*?)\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, TTS_MAX_CHARS);
}

// Older TTS models return raw 16-bit PCM; wrap it in a WAV header so browsers can play it.
function pcmToWav(pcm, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function handleTts(payload, apiKey, response) {
  const text = cleanSpeechText(payload.text);
  if (!text) {
    sendJson(response, 400, { error: "Nothing to read aloud." });
    return;
  }
  const voice = TTS_VOICES.has(payload.voice) ? payload.voice : "Orus";
  // Gemini 3.8 TTS uses the Interactions API. Its generateContent-shaped
  // speechConfig request is rejected even though the model name is valid.
  const body = {
    model: TTS_MODEL,
    input: [{
      type: "user_input",
      content: [{
        type: "text",
        text,
        annotations: [{ type: "speech_metadata", style: TTS_STYLE }],
      }],
    }],
    response_format: { type: "audio", mime_type: "audio/wav", sample_rate: 24000 },
    generation_config: { speech_config: [{ voice }] },
  };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TTS_TIMEOUT_MS);
  try {
    const upstream = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const responseText = await upstream.text();
    if (!upstream.ok) {
      let detail = "";
      try { detail = String(JSON.parse(responseText).error?.message || ""); } catch { /* ignore */ }
      console.error("Gemini TTS rejected the request:", upstream.status, detail.replace(/[\r\n\t]+/g, " ").slice(0, 320) || "no provider detail");
      sendJson(response, 502, { error: `Speech generation failed (${upstream.status}).` });
      return;
    }
    const result = JSON.parse(responseText);
    const audioPart = result?.steps?.filter((step) => step?.type === "model_output")
      .flatMap((step) => step.content || [])
      .find((item) => item?.type === "audio" && typeof item.data === "string");
    if (!audioPart) {
      sendJson(response, 502, { error: "Speech generation returned no audio." });
      return;
    }
    const mimeType = String(audioPart.mime_type || audioPart.mimeType || "audio/wav").toLowerCase();
    let audio = Buffer.from(audioPart.data, "base64");
    if (!(audio.length > 12 && audio.toString("ascii", 0, 4) === "RIFF")) {
      const rate = Number(mimeType.match(/rate=(\d+)/)?.[1] || 24000);
      audio = pcmToWav(audio, rate);
    }
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Length": audio.length,
      "Content-Type": "audio/wav",
      "X-Content-Type-Options": "nosniff",
    });
    response.end(audio);
  } catch (error) {
    console.error("Gemini TTS request failed:", error.name === "AbortError" ? "request timed out" : error.name);
    sendJson(response, 502, { error: error.name === "AbortError" ? "Speech generation timed out." : "Speech generation is temporarily unavailable." });
  } finally {
    clearTimeout(timeout);
  }
}

function validatePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const instruction = payload.system_instruction?.parts;
  const contents = payload.contents;
  if (!Array.isArray(instruction) || instruction.length !== 1 || !Array.isArray(contents) || contents.length !== 1) return false;
  if (!instruction.every((part) => typeof part?.text === "string" && part.text.length <= 4000)) return false;
  const userContent = contents[0];
  if (userContent?.role !== "user" || !Array.isArray(userContent.parts) || userContent.parts.length < 1 || userContent.parts.length > 1 + MAX_IMAGES + 1) return false;
  const question = userContent.parts[0]?.text;
  if (typeof question !== "string" || question.length === 0 || question.length > 20000) return false;
  let imageBase64Total = 0;
  let audioBase64Total = 0;
  let audioCount = 0;
  for (const part of userContent.parts.slice(1)) {
    const media = part?.inlineData;
    if (!media || Object.keys(part).length !== 1 || typeof media.data !== "string"
      || !/^[A-Za-z0-9+/=]+$/.test(media.data)) return false;
    if (IMAGE_TYPES.has(media.mimeType)) {
      imageBase64Total += media.data.length;
      if (imageBase64Total > MAX_IMAGE_BASE64) return false;
    } else if (AUDIO_TYPES.has(media.mimeType)) {
      audioCount += 1;
      audioBase64Total += media.data.length;
      if (audioCount > 1 || audioBase64Total > MAX_AUDIO_BASE64) return false;
    } else return false;
  }
  return true;
}

// Size of the request without the photo, which has its own limit.
function textBytes(payload) {
  const parts = payload?.contents?.[0]?.parts;
  if (!Array.isArray(parts) || !parts.some((part) => part?.inlineData)) return Buffer.byteLength(JSON.stringify(payload));
  const textParts = parts.filter((part) => !part?.inlineData);
  return Buffer.byteLength(JSON.stringify({ ...payload, contents: [{ ...payload.contents[0], parts: textParts }] }));
}

module.exports = async function drEcoHandler(request, response) {
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }

  const requestOrigin = request.headers.origin;
  const requestHost = request.headers.host;
  let originHost = "";
  try {
    originHost = new URL(requestOrigin).host;
  } catch {
    sendJson(response, 403, { error: "A same-origin request is required." });
    return;
  }
  if (!requestHost || originHost.toLowerCase() !== requestHost.toLowerCase()) {
    sendJson(response, 403, { error: "A same-origin request is required." });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    sendJson(response, 503, { error: "The Gemini service is not configured. Set the GEMINI_API_KEY environment variable." });
    return;
  }

  let payload;
  try {
    payload = await readBody(request);
  } catch (error) {
    const status = error instanceof RangeError ? 413 : 400;
    sendJson(response, status, { error: error instanceof RangeError ? error.message : "Request body must be valid JSON." });
    return;
  }
  if (textBytes(payload) > MAX_REQUEST_BYTES) {
    sendJson(response, 413, { error: "Request body is too large." });
    return;
  }
  if (isTtsPayload(payload)) {
    await handleTts(payload, apiKey, response);
    return;
  }
  if (!validatePayload(payload)) {
    sendJson(response, 400, { error: "The Gemini request has an invalid format or exceeds the size limits." });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const upstream = await fetch(`${GEMINI_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const responseText = await upstream.text();
    if (!upstream.ok) {
      let providerMessage = "";
      try {
        const failure = JSON.parse(responseText);
        providerMessage = typeof failure.error?.message === "string" ? failure.error.message : "";
      } catch { /* Do not reflect arbitrary provider response bodies. */ }
      const detail = providerMessage.replace(/[\r\n\t]+/g, " ").slice(0, 320);
      console.error("Gemini provider rejected the request:", upstream.status, detail || "no provider detail");
      sendJson(response, 502, {
        error: `Gemini request failed (${upstream.status})${detail ? `: ${detail}` : "."}`,
      });
      return;
    }

    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      sendJson(response, 502, { error: "Gemini returned an invalid response." });
      return;
    }
    sendJson(response, 200, result);
  } catch (error) {
    console.error("Gemini proxy request failed:", error.name === "AbortError" ? "request timed out" : error.name);
    sendJson(response, 502, { error: error.name === "AbortError" ? "Gemini request timed out." : "Gemini service is temporarily unavailable." });
  } finally {
    clearTimeout(timeout);
  }
};

// Gemini API(generateContent) 호출 — 이미지(Nano Banana)·음원(Lyria)
// 문서: https://ai.google.dev/gemini-api/docs/generate-content/image-generation
//       https://ai.google.dev/gemini-api/docs/music-generation
// 요청 형식은 2026-12-01 실호출로 확인했다(imageConfig.aspectRatio/imageSize, Lyria 기본 MP3).

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";

// ── 이미지 모델 ────────────────────────────────────────────────────────────────
// 가격은 2026-12-01 공식 가격표·보도 기준(1장당 USD, 표준 등급). 바뀔 수 있어 "추정"으로만 알린다.
const IMAGE_MODELS = {
  "gemini-nano-banana-2.1": {
    label: "Nano Banana 2.1",
    sizes: ["1K", "2K", "4K"],
    price: { "1K": 0.0336, "2K": 0.0504, "4K": 0.113 },
    maxRefs: 14,
  },
  "gemini-3.1-flash-lite-image": {
    label: "Nano Banana 2 Lite",
    sizes: ["1K"],
    price: { "1K": 0.0336 },
    maxRefs: 14,
  },
  "gemini-3-pro-image": {
    label: "Nano Banana Pro",
    sizes: ["1K", "2K", "4K"],
    price: { "1K": 0.134, "2K": 0.134, "4K": 0.24 },
    maxRefs: 14,
  },
  "gemini-3.1-flash-image": {
    label: "Nano Banana 2 (구형 — 2.1로 대체됨)",
    sizes: ["512", "1K", "2K", "4K"],
    price: { "512": 0.045, "1K": 0.067, "2K": 0.101, "4K": 0.151 },
    maxRefs: 14,
  },
};
const DEFAULT_IMAGE_MODEL = "gemini-nano-banana-2.1";
const ASPECT_RATIOS = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];
const IMAGE_SIZES = ["512", "1K", "2K", "4K"];

// ── 음원 모델 ─────────────────────────────────────────────────────────────────
const MUSIC_MODELS = {
  "lyria-3.5": { label: "Lyria 3.5 (전곡, 보컬·가사)", price: 0.08, wav: true, images: true },
  "lyria-3-clip-preview": { label: "Lyria 3 Clip (30초)", price: 0.04, wav: false, images: false },
  "lyria-3-pro-preview": { label: "Lyria 3 Pro (전곡, 구형)", price: 0.08, wav: false, images: false },
};
const DEFAULT_MUSIC_MODEL = "lyria-3.5";

function apiKey() {
  const k = (process.env.GEMINI_API_KEY || "").trim();
  if (!k) {
    throw new Error("GEMINI_API_KEY 환경변수가 설정되어 있지 않습니다. Vercel 프로젝트 Settings > Environment Variables에 등록 후 재배포하세요.");
  }
  return k;
}

async function callGenerate(model, body, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${API_BASE}/${model}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e.name === "AbortError") throw new Error(`Gemini API 응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았습니다. 잠시 뒤 다시 시도하세요.`);
    throw new Error(`Gemini API 연결 실패: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { json = null; }
  if (!res.ok) {
    const msg = (json && json.error && json.error.message) || text.slice(0, 500) || `HTTP ${res.status}`;
    let hint = "";
    if (res.status === 429) hint = " (요청 한도 초과 — 재시도하지 말고 잠시 뒤에)";
    else if (res.status === 400 && /API key/i.test(msg)) hint = " (API 키 문제 — GEMINI_API_KEY 값을 확인)";
    else if (res.status === 403) hint = " (권한·결제 문제 — Google AI Studio 결제 등록과 API 키 제한을 확인)";
    const err = new Error(`Gemini API 오류 HTTP ${res.status}: ${msg}${hint}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

function splitParts(json) {
  const cand = (json && json.candidates && json.candidates[0]) || {};
  const parts = (cand.content && cand.content.parts) || [];
  const media = [];
  const texts = [];
  for (const p of parts) {
    const inline = p.inlineData || p.inline_data;
    if (inline && inline.data) {
      media.push({ mimeType: inline.mimeType || inline.mime_type || "application/octet-stream", buffer: Buffer.from(inline.data, "base64") });
    } else if (typeof p.text === "string" && !p.thought) {
      texts.push(p.text);
    }
  }
  const blockReason = json && json.promptFeedback && json.promptFeedback.blockReason;
  return { media, texts, finishReason: cand.finishReason, blockReason, usage: json && json.usageMetadata };
}

// 참조 이미지: http(s) 주소만 받는다. 이 서버가 만든 파일 주소를 넣으면 이어서 고칠 수 있다.
async function fetchReferenceImages(urls, max) {
  const list = (Array.isArray(urls) ? urls : []).filter(Boolean);
  if (list.length > max) throw new Error(`참조 이미지는 최대 ${max}장입니다(받은 수 ${list.length}).`);
  const out = [];
  for (const u of list) {
    if (!/^https?:\/\//i.test(u)) throw new Error(`참조 이미지는 http(s) 주소만 받습니다: ${String(u).slice(0, 80)}`);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const r = await fetch(u, { signal: ctrl.signal, headers: { "User-Agent": "Mozilla/5.0 gemini-media-mcp" } });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const ct = (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      const buf = Buffer.from(await r.arrayBuffer());
      const mime = ct.startsWith("image/") ? ct : sniffImageMime(buf);
      if (!mime) throw new Error("이미지 파일이 아닙니다");
      if (buf.length > 7 * 1024 * 1024) throw new Error("7MB를 넘습니다");
      out.push({ inline_data: { mime_type: mime, data: buf.toString("base64") } });
    } catch (e) {
      throw new Error(`참조 이미지를 받지 못했습니다(${u.slice(0, 80)}): ${e.name === "AbortError" ? "20초 초과" : e.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  return out;
}

function sniffImageMime(b) {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg";
  if (b.slice(0, 4).toString() === "RIFF" && b.slice(8, 12).toString() === "WEBP") return "image/webp";
  if (b.slice(0, 3).toString() === "GIF") return "image/gif";
  return null;
}

async function generateImage(args) {
  const prompt = String((args && args.prompt) || "").trim();
  if (!prompt) throw new Error("prompt는 필수입니다.");
  const model = IMAGE_MODELS[args.model] ? args.model : DEFAULT_IMAGE_MODEL;
  const spec = IMAGE_MODELS[model];
  const aspectRatio = ASPECT_RATIOS.includes(args.aspect_ratio) ? args.aspect_ratio : "1:1";
  let imageSize = IMAGE_SIZES.includes(String(args.image_size)) ? String(args.image_size) : "1K";
  let sizeNote = "";
  if (!spec.sizes.includes(imageSize)) {
    // 요청보다 크지만 가장 가까운 크기, 없으면 그 모델의 최대 크기. (1.5.0 전에는 늘 최대 크기라 512 요청이 4K로 만들어져 비쌌다)
    const rank = (x) => IMAGE_SIZES.indexOf(x);
    const use = spec.sizes.find((x) => rank(x) >= rank(imageSize)) || spec.sizes[spec.sizes.length - 1];
    sizeNote = `${spec.label}는 ${imageSize}를 지원하지 않아 ${use}로 만들었습니다.`;
    imageSize = use;
  }
  const refs = await fetchReferenceImages(args.reference_images, spec.maxRefs);
  const body = {
    contents: [{ parts: [{ text: prompt }, ...refs] }],
    generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio, imageSize } },
  };
  if (args.google_search === true) body.tools = [{ google_search: {} }];
  const t0 = Date.now();
  const json = await callGenerate(model, body, 240000);
  const r = splitParts(json);
  const img = r.media.find((m) => m.mimeType.startsWith("image/"));
  if (!img) {
    const why = r.blockReason ? `차단 사유 ${r.blockReason}` : `finishReason ${r.finishReason || "없음"}`;
    throw new Error(`이미지가 생성되지 않았습니다(${why}). ${r.texts.join(" ").slice(0, 300)}`.trim());
  }
  return {
    model, label: spec.label, aspectRatio, imageSize, sizeNote,
    mimeType: img.mimeType, buffer: img.buffer, dims: imageDims(img.buffer),
    modelText: r.texts.join("\n").trim(),
    refCount: refs.length,
    priceUsd: spec.price[imageSize],
    usage: r.usage || null,
    seconds: Math.round((Date.now() - t0) / 100) / 10,
  };
}

// Lyria에는 가사·연주곡·길이 인자가 따로 없어 프롬프트에 글로 넣는다(1.5.0 전에는 말없이 버렸다).
function musicPrompt(args, model) {
  const notes = [];
  const parts = [String((args && args.prompt) || "").trim()];
  const lyrics = String(args.lyrics || "").trim();
  if (args.instrumental === true || args.instrumental === "true") {
    parts.push("Instrumental only, no vocals.");
    notes.push("연주곡 지정은 프롬프트에 글로 넣었습니다.");
  }
  if (args.length_seconds != null) {
    if (model === "lyria-3-clip-preview") notes.push(`이 모델은 30초 고정이라 길이 지정(${args.length_seconds}초)은 적용되지 않습니다.`);
    else {
      parts.push(`Target length: about ${args.length_seconds} seconds.`);
      notes.push(`길이 ${args.length_seconds}초는 프롬프트에 글로 넣었습니다 — Lyria는 길이를 정확히 맞추지 않습니다(정확히 맞추려면 engine=elevenlabs).`);
    }
  }
  if (lyrics) { parts.push(`Lyrics:\n${lyrics}`); notes.push("주신 가사를 프롬프트에 넣었습니다 — 아래 가사가 준 것과 같은지 확인하세요."); }
  return { text: parts.join("\n\n"), notes };
}

async function generateMusic(args) {
  const prompt = String((args && args.prompt) || "").trim();
  if (!prompt) throw new Error("prompt는 필수입니다.");
  const model = MUSIC_MODELS[args.model] ? args.model : DEFAULT_MUSIC_MODEL;
  const spec = MUSIC_MODELS[model];
  const mp = musicPrompt(args, model);
  const wantWav = String(args.format || "mp3").toLowerCase() === "wav";
  if (wantWav && !spec.wav) throw new Error(`${spec.label}는 WAV를 지원하지 않습니다. format을 mp3로 하거나 lyria-3.5를 쓰세요.`);
  const refs = spec.images ? await fetchReferenceImages(args.reference_images, 10) : [];
  if (!spec.images && Array.isArray(args.reference_images) && args.reference_images.length) {
    throw new Error(`${spec.label}는 참조 이미지를 받지 않습니다. lyria-3.5를 쓰세요.`);
  }
  const body = { contents: [{ parts: [{ text: mp.text }, ...refs] }] };
  if (wantWav) body.generationConfig = { responseModalities: ["AUDIO", "TEXT"], responseFormat: { audio: { mimeType: "AUDIO_WAV" } } };
  const t0 = Date.now();
  const json = await callGenerate(model, body, 270000);
  const r = splitParts(json);
  const audio = r.media.find((m) => m.mimeType.startsWith("audio/"));
  if (!audio) {
    const why = r.blockReason ? `차단 사유 ${r.blockReason}` : `finishReason ${r.finishReason || "없음"}`;
    throw new Error(`음원이 생성되지 않았습니다(${why}). 특정 가수 목소리·기존 곡 가사를 요청하면 안전 필터에 막힙니다. ${r.texts.join(" ").slice(0, 300)}`.trim());
  }
  const isWav = /wav/i.test(audio.mimeType) || audio.buffer.slice(0, 4).toString() === "RIFF";
  return {
    model, label: spec.label,
    mimeType: isWav ? "audio/wav" : "audio/mpeg", ext: isWav ? "wav" : "mp3",
    buffer: audio.buffer,
    durationSec: isWav ? wavDuration(audio.buffer) : mp3Duration(audio.buffer),
    lyrics: r.texts.join("\n").trim(),
    notes: mp.notes,
    priceUsd: spec.price,
    usage: r.usage || null,
    seconds: Math.round((Date.now() - t0) / 100) / 10,
  };
}

async function listMediaModels() {
  const res = await fetch(`${API_BASE}?pageSize=1000`, { headers: { "x-goog-api-key": apiKey() } });
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new Error((json && json.error && json.error.message) || `HTTP ${res.status}`);
  return (json.models || [])
    .map((m) => m.name.replace(/^models\//, ""))
    .filter((n) => /image|banana|lyria/.test(n));
}

// ── 파일 정보 ─────────────────────────────────────────────────────────────────
function imageDims(b) {
  try {
    if (b[0] === 0x89 && b[1] === 0x50) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    if (b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i < b.length - 9) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        const len = b.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
        }
        i += 2 + len;
      }
    }
  } catch (e) { /* 크기를 못 읽어도 생성 결과에는 영향 없음 */ }
  return null;
}

function wavDuration(b) {
  try {
    const byteRate = b.readUInt32LE(28);
    let i = 12;
    while (i < b.length - 8) {
      const id = b.slice(i, i + 4).toString();
      const size = b.readUInt32LE(i + 4);
      if (id === "data") return Math.round((Math.min(size, b.length - i - 8) / byteRate) * 10) / 10;
      i += 8 + size + (size % 2);
    }
  } catch (e) { /* 무시 */ }
  return null;
}

// MP3 프레임을 끝까지 세어 길이를 낸다(CBR·VBR 모두).
function mp3Duration(b) {
  try {
    let i = 0;
    if (b.slice(0, 3).toString() === "ID3") {
      const sz = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
      i = 10 + sz;
    }
    const BR = {
      1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
      2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
    };
    const SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
    let samples = 0, rate = 0, frames = 0;
    while (i < b.length - 4) {
      if (b[i] !== 0xff || (b[i + 1] & 0xe0) !== 0xe0) { i++; continue; }
      const ver = (b[i + 1] >> 3) & 3; // 3=MPEG1, 2=MPEG2, 0=MPEG2.5
      const layer = (b[i + 1] >> 1) & 3; // 1=Layer III
      const bri = (b[i + 2] >> 4) & 15, sri = (b[i + 2] >> 2) & 3, pad = (b[i + 2] >> 1) & 1;
      if (ver === 1 || layer !== 1 || bri === 0 || bri === 15 || sri === 3) { i++; continue; }
      const br = BR[ver === 3 ? 1 : 2][bri] * 1000;
      const sr = SR[ver][sri];
      const spf = ver === 3 ? 1152 : 576;
      const len = Math.floor((spf / 8) * br / sr) + pad;
      if (len < 4) { i++; continue; }
      samples += spf; rate = sr; frames++;
      i += len;
    }
    if (!frames) return null;
    return Math.round((samples / rate) * 10) / 10;
  } catch (e) {
    return null;
  }
}

module.exports = {
  fetchReferenceImages,
  generateImage, generateMusic, listMediaModels,
  IMAGE_MODELS, MUSIC_MODELS, ASPECT_RATIOS, IMAGE_SIZES, DEFAULT_IMAGE_MODEL, DEFAULT_MUSIC_MODEL,
  mp3Duration, wavDuration, imageDims,
};

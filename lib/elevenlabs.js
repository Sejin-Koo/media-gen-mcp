// ElevenLabs API — 음성 합성(TTS)·여러 목소리 대화·효과음·음악·받아쓰기(STT)·목소리 검색·구독 크레딧
// 문서: https://elevenlabs.io/docs/api-reference (OpenAPI https://api.elevenlabs.io/openapi.json)
// 인증: 헤더 xi-api-key = ELEVENLABS_API_KEY
// 실측(2026-12-10, 무료 플랜 키):
//   - TTS·대화·효과음·받아쓰기는 정상. 응답 헤더 character-cost = 차감 크레딧.
//     TTS eleven_v4 한글 14자 → 12크레딧, 대화(2줄) 10, 효과음 1초 20(길이를 안 주면 100), 받아쓰기 2초 1.
//   - 무료 플랜은 목소리 라이브러리(공유) 목소리를 API로 못 쓴다 → 402 paid_plan_required.
//   - 음악(/v1/music)은 무료 플랜이 못 쓴다 → 402 paid_plan_required. 유료 전환 전에는 시험하지 못한 경로다.
//   - 44.1kHz WAV·PCM은 Pro 이상, 192kbps MP3는 Creator 이상(공식 문서). 그래서 wav는 44.1kHz를 먼저 시도하고 막히면 24kHz로 다시 만든다.
//   - 동시 요청 상한(무료) 2건 — 응답 헤더 maximum-concurrent-requests.

const BASE = "https://api.elevenlabs.io";

// 음성 모델 — 크레딧 배율은 GET /v1/models의 model_rates.character_cost_multiplier(2026-12-10 조회값). 바뀔 수 있어 안내에만 쓴다.
const TTS_MODELS = {
  eleven_v4: { label: "Eleven v4 (최신·129개 언어·감정 표현)", mult: 1 },
  eleven_v4_turbo: { label: "Eleven v4 Turbo (빠름·크레딧 절반)", mult: 0.5 },
  eleven_v3: { label: "Eleven v3 (감정 태그 [whispers] 등, 5,000자 상한)", mult: 1 },
  eleven_multilingual_v2: { label: "Eleven Multilingual v2 (안정적인 낭독)", mult: 1 },
  eleven_flash_v2_5: { label: "Eleven Flash v2.5 (가장 빠름·크레딧 절반)", mult: 0.5 },
};
const DEFAULT_TTS_MODEL = "eleven_v4";
const DIALOGUE_MODELS = ["eleven_v4", "eleven_v3"];
const SFX_MODELS = ["eleven_text_to_sound_v2", "eleven_text_to_sound_v3"];
const DEFAULT_SFX_MODEL = "eleven_text_to_sound_v3";
const MUSIC_MODELS = ["music_v2_5", "music_v2", "music_v1"];
const DEFAULT_MUSIC_MODEL = "music_v2_5";
const STT_MODELS = ["scribe_v3", "scribe_v2", "scribe_v1"];
const DEFAULT_STT_MODEL = "scribe_v3";
const KEYTERMS_MAX = 100;
const SEG_SOFT_SEC = 60, SEG_MAX_SEC = 120;
// 기본 목소리 — 계정 기본(premade) 목소리라 무료 플랜에서도 API로 쓸 수 있다. 다국어 모델이면 한국어도 읽는다.
const DEFAULT_VOICE = { id: "XrExE9yKIg1WjnnlVkGX", name: "Matilda" };

function available() { return !!(process.env.ELEVENLABS_API_KEY || "").trim(); }
function apiKey() {
  const k = (process.env.ELEVENLABS_API_KEY || "").trim();
  if (!k) throw new Error("ELEVENLABS_API_KEY 환경변수가 설정되어 있지 않습니다. Vercel 프로젝트 Settings > Environment Variables에 등록 후 재배포하세요.");
  return k;
}

function explain(status, body) {
  let d = null;
  try { d = JSON.parse(body).detail; } catch (e) { d = null; }
  const msg = d && typeof d === "object" ? (d.message || JSON.stringify(d)) : (typeof d === "string" ? d : String(body || "").slice(0, 300));
  const code = d && typeof d === "object" ? (d.code || d.status || "") : "";
  if (status === 402) return `ElevenLabs 유료 플랜이 필요한 기능입니다(402 ${code}): ${msg}`;
  if (status === 401) return `ElevenLabs 키가 거부되었습니다(401 ${code}): ${msg} — 키가 맞는지, 키 권한(범위)에 이 기능이 켜져 있는지 확인하세요.`;
  if (status === 429) return `ElevenLabs 요청 한도에 걸렸습니다(429 ${code}): ${msg} — 동시 요청 수(무료 2건) 또는 남은 크레딧을 확인하세요.`;
  if (status === 422 || status === 400) return `ElevenLabs가 요청을 거부했습니다(${status} ${code}): ${msg}`;
  return `ElevenLabs 오류(HTTP ${status} ${code}): ${msg}`;
}

// 공통 호출. expect: "audio" | "json"
async function call(path, { method = "POST", query, json, form, expect = "audio", timeoutMs = 240000 } = {}) {
  const url = new URL(BASE + path);
  if (query) for (const [k, v] of Object.entries(query)) {
    if (v == null || v === "") continue;
    if (Array.isArray(v)) v.forEach((x) => url.searchParams.append(k, x));
    else url.searchParams.set(k, String(v));
  }
  const headers = { "xi-api-key": apiKey() };
  let body;
  if (json) { headers["Content-Type"] = "application/json"; body = JSON.stringify(json); }
  else if (form) body = form;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: ctrl.signal });
  } catch (e) {
    throw new Error(e.name === "AbortError" ? `ElevenLabs 응답이 ${Math.round(timeoutMs / 1000)}초 안에 오지 않았습니다.` : `ElevenLabs 연결 실패: ${e.message}`);
  } finally { clearTimeout(timer); }
  const h = (n) => res.headers.get(n);
  const meta = {
    status: res.status,
    credits: h("character-cost") != null ? Number(h("character-cost")) : null,
    requestId: h("request-id") || h("x-request-id") || null,
    historyItemId: h("history-item-id") || null,
    contentType: (h("content-type") || "").split(";")[0].trim(),
    fiatCost: h("fiat-cost-before-overages") != null ? Number(h("fiat-cost-before-overages")) : null,
  };
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    const err = new Error(explain(res.status, t));
    err.status = res.status;
    throw err;
  }
  if (expect === "json") return Object.assign(meta, { json: await res.json() });
  const buffer = Buffer.from(await res.arrayBuffer());
  if (!buffer.length) throw new Error("ElevenLabs가 빈 음성 파일을 돌려줬습니다.");
  return Object.assign(meta, { buffer });
}

// 출력 형식: mp3(기본 44.1kHz 128kbps) / wav(44.1kHz 먼저, 요금제에 막히면 24kHz)
function formatCandidates(format) {
  return format === "wav" ? ["wav_44100", "wav_24000"] : ["mp3_44100_128"];
}
async function callAudio(path, json, format, timeoutMs) {
  const cands = formatCandidates(format);
  let lastErr, note = null;
  for (let i = 0; i < cands.length; i++) {
    try {
      const r = await call(path, { query: { output_format: cands[i] }, json, timeoutMs });
      if (i > 0) note = `44.1kHz WAV는 지금 요금제(Pro 미만)에서 막혀 ${cands[i].replace("wav_", "")}Hz WAV로 만들었습니다.`;
      return Object.assign(r, { outputFormat: cands[i], formatNote: note, ext: cands[i].startsWith("wav") ? "wav" : "mp3", mimeType: cands[i].startsWith("wav") ? "audio/wav" : "audio/mpeg" });
    } catch (e) {
      lastErr = e;
      if (!(i + 1 < cands.length && [400, 402, 403, 422].includes(e.status))) throw e;
    }
  }
  throw lastErr;
}

// 길이(초) — WAV는 헤더, MP3는 128kbps 고정 비트레이트로 근사
function audioSeconds(buf, ext) {
  try {
    if (ext === "wav" && buf.toString("ascii", 0, 4) === "RIFF") {
      const byteRate = buf.readUInt32LE(28);
      let off = 12;
      while (off + 8 <= buf.length) {
        const id = buf.toString("ascii", off, off + 4), size = buf.readUInt32LE(off + 4);
        if (id === "data") return byteRate ? Math.min(size, buf.length - off - 8) / byteRate : null;
        off += 8 + size;
      }
      return null;
    }
    if (ext === "mp3") {
      let start = 0;
      if (buf.toString("ascii", 0, 3) === "ID3") start = 10 + ((buf[6] & 0x7f) << 21 | (buf[7] & 0x7f) << 14 | (buf[8] & 0x7f) << 7 | (buf[9] & 0x7f));
      return (buf.length - start) * 8 / 128000;
    }
  } catch (e) { return null; }
  return null;
}

// ── 목소리 ───────────────────────────────────────────────────────────────────
const VOICE_ID_RE = /^[A-Za-z0-9]{20}$/;
let myVoicesCache = null;

async function myVoices() {
  if (myVoicesCache && Date.now() - myVoicesCache.at < 600000) return myVoicesCache.list;
  const out = [];
  let token = null;
  for (let i = 0; i < 5; i++) {
    const r = await call("/v2/voices", { method: "GET", expect: "json", timeoutMs: 20000, query: { page_size: 100, next_page_token: token } });
    out.push(...(r.json.voices || []));
    if (!r.json.has_more || !r.json.next_page_token) break;
    token = r.json.next_page_token;
  }
  myVoicesCache = { at: Date.now(), list: out };
  return out;
}

// 이름(앞부분 일치, 대소문자 무시) 또는 voice_id → { id, name, source }
async function resolveVoice(v) {
  const s = String(v || "").trim();
  if (!s) return { id: DEFAULT_VOICE.id, name: DEFAULT_VOICE.name, source: "기본" };
  const list = await myVoices().catch(() => []);
  if (VOICE_ID_RE.test(s)) {
    const hit = list.find((x) => x.voice_id === s);
    return { id: s, name: hit ? hit.name.split(" - ")[0] : s, source: hit && !fromLibrary(hit) ? "내 목소리" : "라이브러리 목소리(무료 플랜이면 402)" };
  }
  const low = s.toLowerCase();
  const hit = list.find((x) => x.name.toLowerCase() === low) || list.find((x) => x.name.toLowerCase().split(" - ")[0] === low) || list.find((x) => x.name.toLowerCase().startsWith(low));
  if (!hit) {
    const names = list.map((x) => x.name.split(" - ")[0]).join(", ");
    throw new Error(`목소리 '${s}'를 내 목소리 목록에서 찾지 못했습니다. 쓸 수 있는 이름: ${names || "(목록 조회 실패)"} — 라이브러리 목소리는 media_list_voices(scope=library)로 찾아 voice_id를 넣으세요.`);
  }
  return { id: hit.voice_id, name: hit.name.split(" - ")[0], source: fromLibrary(hit) ? "라이브러리 목소리(무료 플랜이면 402)" : "내 목소리" };
}

// 계정 목록(/v2/voices)에 보이지만 공유 라이브러리에서 온 목소리 — premade·generated·cloned가 아니고 남이 만든 것
function fromLibrary(v) {
  return !!v && !["premade", "generated", "cloned"].includes(v.category) && v.is_owner === false;
}

function voiceRow(v, lib) {
  const L = v.labels || {};
  return {
    voice_id: v.voice_id,
    이름: v.name,
    성별: lib ? v.gender : L.gender,
    연령: lib ? v.age : L.age,
    억양: lib ? v.accent : L.accent,
    언어: lib ? v.language : L.language,
    용도: lib ? v.use_case : L.use_case,
    분류: lib ? "라이브러리" : (v.category || "") + (fromLibrary(v) ? "(라이브러리에서 저장)" : ""),
    // 무료 플랜은 라이브러리 목소리를 API로 못 쓴다 — 라이브러리에서 저장해 '내 목소리'에 보이는 것도 마찬가지(2026-12-10 실측 402)
    "무료 플랜 API 사용": lib || fromLibrary(v) ? "불가(유료 플랜 필요)" : "가능",
    사용자수: lib ? (v.cloned_by_count != null ? v.cloned_by_count : null) : null,
    미리듣기: v.preview_url || "",
    설명: String(v.description || "").replace(/\s+/g, " ").slice(0, 140),
  };
}

async function listVoices(args) {
  const scope = args.scope === "library" ? "library" : "mine";
  const n = Math.min(100, Math.max(1, Number(args.page_size) || 30));
  if (scope === "mine") {
    let list = await myVoices();
    const q = String(args.search || "").trim().toLowerCase();
    const norm = (x) => String(x || "").toLowerCase().trim().replace(/[\s-]+/g, "_");
    const f = (k, val) => !val || norm(k) === norm(val);
    list = list.filter((v) => {
      const L = v.labels || {};
      if (q && !(`${v.name} ${v.description || ""} ${Object.values(L).join(" ")}`.toLowerCase().includes(q))) return false;
      return f(L.gender, args.gender) && f(L.age, args.age) && f(L.use_case, args.use_case) && f(L.language, args.language);
    });
    return { scope, total: list.length, rows: list.slice(0, n).map((v) => voiceRow(v, false)) };
  }
  const r = await call("/v1/shared-voices", { method: "GET", expect: "json", timeoutMs: 20000, query: { page_size: n, search: args.search, language: args.language, gender: args.gender, age: args.age, use_cases: args.use_case, sort: "cloned_by_count" } });
  const vs = r.json.voices || [];
  return { scope, total: null, hasMore: !!r.json.has_more, rows: vs.map((v) => voiceRow(v, true)) };
}

// ── 생성 ─────────────────────────────────────────────────────────────────────
function num(v, lo, hi) {
  if (v == null || v === "") return undefined;
  const x = Number(v);
  if (!Number.isFinite(x)) return undefined;
  return Math.min(hi, Math.max(lo, x));
}

async function speech(args) {
  const text = String(args.text || "").trim();
  if (!text) throw new Error("text는 필수입니다.");
  const model = TTS_MODELS[args.model] ? args.model : DEFAULT_TTS_MODEL;
  const notes = [];
  if (args.language_code && model === "eleven_multilingual_v2") notes.push("이 모델은 언어 고정을 받지 않아 language_code는 적용하지 않았습니다(글을 보고 고릅니다).");
  const voice = await resolveVoice(args.voice);
  const vs = {};
  const st = num(args.stability, 0, 1), si = num(args.similarity_boost, 0, 1), sy = num(args.style, 0, 1), sp = num(args.speed, 0.7, 1.2);
  if (st != null) vs.stability = st;
  if (si != null) vs.similarity_boost = si;
  if (sy != null) vs.style = sy;
  if (sp != null) vs.speed = sp;
  const body = { text, model_id: model };
  if (Object.keys(vs).length) body.voice_settings = vs;
  if (args.language_code && model !== "eleven_multilingual_v2") body.language_code = String(args.language_code);
  if (args.seed != null && args.seed !== "") body.seed = Number(args.seed);
  const t0 = Date.now();
  const r = await callAudio(`/v1/text-to-speech/${voice.id}`, body, args.format);
  return Object.assign(r, { model, modelLabel: TTS_MODELS[model].label, notes, voices: [voice], chars: text.length, seconds: (Date.now() - t0) / 1000, durationSec: audioSeconds(r.buffer, r.ext) });
}

async function dialogue(args) {
  let lines = args.dialogue;
  if (typeof lines === "string") { try { lines = JSON.parse(lines); } catch (e) { throw new Error("dialogue는 [{\"voice\":\"이름 또는 voice_id\",\"text\":\"대사\"}] 형태의 배열이어야 합니다."); } }
  if (!Array.isArray(lines) || !lines.length) throw new Error("dialogue에 대사가 없습니다.");
  if (args.model && !DIALOGUE_MODELS.includes(args.model)) throw new Error(`대화 음성은 ${args.model}로 만들 수 없습니다(만들지 않았고 크레딧도 쓰지 않았습니다). model을 ${DIALOGUE_MODELS.join("·")} 중에서 고르거나 비우세요.`);
  const notes = [];
  const unused = ["voice", "speed", "stability", "similarity_boost", "style"].filter((k) => args[k] != null);
  if (unused.length) notes.push(`대화 음성에는 적용되지 않은 지정: ${unused.join("·")}(text 낭독만 지원${unused.includes("voice") ? ", 목소리는 대사마다 voice로" : ""}).`);
  if (args.text) notes.push("dialogue가 있어 text는 읽지 않았습니다.");
  const resolved = {};
  const inputs = [];
  for (const ln of lines) {
    const t = String((ln && ln.text) || "").trim();
    if (!t) continue;
    const key = String((ln && (ln.voice || ln.voice_id)) || "");
    if (!resolved[key]) resolved[key] = await resolveVoice(key);
    inputs.push({ text: t, voice_id: resolved[key].id });
  }
  if (!inputs.length) throw new Error("dialogue의 text가 모두 비어 있습니다.");
  const uniq = Object.values(resolved);
  if (new Set(uniq.map((v) => v.id)).size > 10) throw new Error("대화의 서로 다른 목소리는 최대 10개입니다.");
  const model = DIALOGUE_MODELS.includes(args.model) ? args.model : DIALOGUE_MODELS[0];
  const body = { inputs, model_id: model };
  if (args.language_code) body.language_code = String(args.language_code);
  if (args.seed != null && args.seed !== "") body.seed = Number(args.seed);
  const t0 = Date.now();
  const r = await callAudio("/v1/text-to-dialogue", body, args.format);
  const chars = inputs.reduce((a, x) => a + x.text.length, 0);
  return Object.assign(r, { model, modelLabel: (TTS_MODELS[model] || {}).label || model, notes, voices: uniq, lines: inputs.length, chars, seconds: (Date.now() - t0) / 1000, durationSec: audioSeconds(r.buffer, r.ext) });
}

async function soundEffect(args) {
  const text = String(args.prompt || "").trim();
  if (!text) throw new Error("prompt는 필수입니다.");
  const model = SFX_MODELS.includes(args.model) ? args.model : DEFAULT_SFX_MODEL;
  const body = { text, model_id: model };
  const d = num(args.duration_seconds, 0.5, 30);
  if (d != null) body.duration_seconds = d;
  const pi = num(args.prompt_influence, 0, 1);
  if (pi != null) body.prompt_influence = pi;
  if (args.loop === true || args.loop === "true") body.loop = true;
  const t0 = Date.now();
  const r = await callAudio("/v1/sound-generation", body, args.format);
  return Object.assign(r, { model, requestedSec: d, loop: !!body.loop, seconds: (Date.now() - t0) / 1000, durationSec: audioSeconds(r.buffer, r.ext) });
}

async function music(args) {
  const prompt = String(args.prompt || "").trim();
  if (!prompt) throw new Error("prompt는 필수입니다.");
  if (args.format === "wav") throw new Error("ElevenLabs 음원은 MP3로만 만듭니다(만들지 않았고 크레딧도 쓰지 않았습니다). format을 mp3로 하거나, WAV가 필요하면 engine=lyria와 model=lyria-3.5를 쓰세요.");
  const model = MUSIC_MODELS.includes(args.elevenlabs_model) ? args.elevenlabs_model : DEFAULT_MUSIC_MODEL;
  const notes = [];
  if ((args.reference_images || []).length) notes.push("참조 이미지는 ElevenLabs 음원에 적용되지 않습니다(engine=lyria의 lyria-3.5만).");
  const body = { prompt, model_id: model };
  const len = num(args.length_seconds, 3, 600);
  if (len != null) body.music_length_ms = Math.round(len * 1000);
  if (args.instrumental === true || args.instrumental === "true") body.force_instrumental = true;
  if (args.lyrics) body.lyrics_text = String(args.lyrics);
  const t0 = Date.now();
  const r = await call("/v1/music", { query: { output_format: "mp3_44100_128" }, json: body, timeoutMs: 280000 });
  return Object.assign(r, { model, notes, ext: "mp3", mimeType: "audio/mpeg", seconds: Math.round((Date.now() - t0) / 100) / 10, durationSec: audioSeconds(r.buffer, "mp3") });
}

// 받아쓰기 — 공개 주소(음성·영상 파일, 유튜브 등)를 ElevenLabs가 직접 받아 처리한다.
async function transcribe(args) {
  const src = String(args.source_url || "").trim();
  if (!/^https?:\/\//i.test(src)) throw new Error("source_url에 음성·영상 파일의 http(s) 주소를 넣으세요(이 서버가 만든 파일 주소, 공개 파일 주소, 유튜브 주소 등).");
  const model = STT_MODELS.includes(args.model) ? args.model : DEFAULT_STT_MODEL;
  const form = new FormData();
  form.append("model_id", model);
  form.append("source_url", src);
  const diarize = !(args.diarize === false || args.diarize === "false");
  form.append("diarize", String(diarize));
  if (args.language_code) form.append("language_code", String(args.language_code));
  const ns = num(args.num_speakers, 1, 32);
  if (ns != null) form.append("num_speakers", String(Math.round(ns)));
  form.append("tag_audio_events", String(args.tag_audio_events === true || args.tag_audio_events === "true"));
  let kt = args.keyterms;
  if (typeof kt === "string") {
    if (kt.trim().startsWith("[")) { try { kt = JSON.parse(kt); } catch (e) { throw new Error("keyterms 배열을 읽지 못했습니다. [\"포니링크\",\"링크아이\"]처럼 넣거나 쉼표로 나눠 적으세요."); } }
    else kt = kt.split(/[,\n]/);
  }
  const terms = [...new Set((Array.isArray(kt) ? kt : []).map((x) => String(x).trim()).filter(Boolean))];
  terms.slice(0, KEYTERMS_MAX).forEach((x) => form.append("keyterms", x));
  const notes = [];
  if (terms.length > KEYTERMS_MAX) notes.push(`고유명사는 ${KEYTERMS_MAX}개까지만 씁니다 — ${terms.length}개 중 앞 ${KEYTERMS_MAX}개만 넣었습니다(빠진 첫 낱말: ${terms[KEYTERMS_MAX]}).`);
  const t0 = Date.now();
  const r = await call("/v1/speech-to-text", { form, expect: "json", timeoutMs: 280000 });
  const j = r.json || {};
  // 화자별 구간: 같은 화자가 이어지는 단어를 한 줄로 묶되, 길어지면 문장 끝(1분 뒤)이나 2분에서 줄을 나눠 시각을 새로 붙인다
  // (1.5.0 전에는 화자 구분을 끄거나 한 사람이 길게 말하면 시각이 맨 앞 하나뿐이었다)
  const tooLong = (seg, at) => at - seg.start >= SEG_MAX_SEC || (at - seg.start >= SEG_SOFT_SEC && /[.?!。？！…]["'”’)]*\s*$/.test(seg.text));
  const segs = [];
  for (const w of j.words || []) {
    if (w.type === "spacing" && segs.length) { segs[segs.length - 1].text += w.text; continue; }
    const sp = w.speaker_id || "";
    const last = segs[segs.length - 1];
    if (last && last.speaker === sp && !tooLong(last, w.start)) { last.text += w.text; last.end = w.end; }
    else segs.push({ speaker: sp, start: w.start, end: w.end, text: w.text });
  }
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return `${String(Math.floor(s / 3600)).padStart(2, "0")}:${String(Math.floor(s / 60) % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
  const speakers = [...new Set(segs.map((s) => s.speaker).filter(Boolean))];
  const lines = segs.map((s) => `[${fmt(s.start)}] ${s.speaker ? s.speaker.replace("speaker_", "화자") + ": " : ""}${s.text.trim()}`).filter((l) => !/\]\s*$/.test(l));
  return Object.assign(r, { model, notes, text: j.text || "", language: j.language_code || null, languageProb: j.language_probability, durationSec: j.audio_duration_secs, transcriptionId: j.transcription_id, speakers, lines, seconds: (Date.now() - t0) / 1000 });
}

// 구독·크레딧 — GET /v1/user/subscription (조회는 크레딧을 쓰지 않는다)
async function subscription() {
  const r = await call("/v1/user/subscription", { method: "GET", expect: "json", timeoutMs: 15000 });
  const d = r.json || {};
  return {
    tier: d.tier, status: d.status, used: d.character_count, limit: d.character_limit,
    remaining: d.character_limit != null && d.character_count != null ? d.character_limit - d.character_count : null,
    resetKst: d.next_character_count_reset_unix ? new Date(d.next_character_count_reset_unix * 1000 + 9 * 3600000).toISOString().slice(0, 16).replace("T", " ") : null,
    resetIso: d.next_character_count_reset_unix ? new Date(d.next_character_count_reset_unix * 1000).toISOString() : null,
    period: d.character_refresh_period, currency: d.currency,
    overage: d.current_overage ? `${d.current_overage.amount} ${d.current_overage.currency}` : null,
    nextInvoice: d.next_invoice || null,
    voiceSlots: `${d.voice_slots_used}/${d.voice_limit}`,
  };
}

module.exports = {
  available, speech, dialogue, soundEffect, music, transcribe, listVoices, subscription, resolveVoice, audioSeconds,
  TTS_MODELS, DEFAULT_TTS_MODEL, DIALOGUE_MODELS, SFX_MODELS, DEFAULT_SFX_MODEL, MUSIC_MODELS, DEFAULT_MUSIC_MODEL, STT_MODELS, DEFAULT_STT_MODEL, DEFAULT_VOICE,
};

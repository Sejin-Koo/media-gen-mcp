// 모의 시험(과금 없음): 회사 API 응답을 흉내 내어 말없이 바뀌던 값들을 확인한다. 실행: node scripts/mocktest.js
process.env.GEMINI_API_KEY = process.env.OPENAI_API_KEY = process.env.ELEVENLABS_API_KEY = "x";
delete process.env.KV_REST_API_URL; delete process.env.BLOB_READ_WRITE_TOKEN;
const S = require("../lib/store"), U = require("../lib/usage"), GB = require("../lib/gcpbilling");
const png = (n) => { const b = Buffer.alloc(n); b[0] = 0x89; b[1] = 0x50; b.writeUInt32BE(100, 16); b.writeUInt32BE(100, 20); return b; };
let sent = [], imgSize = 2000, words = [], saveFails = 0;
S.saveMedia = async () => { if (saveFails > 0) { saveFails--; throw new Error("모의 저장 실패"); } return { saved: true, url: "https://f/x", downloadUrl: "https://f/x?download=1", expiresKst: "2027-01-27" }; };
console.log = ((o) => (...a) => { if (!/^\[(usage|tool)\]/.test(String(a[0]))) o(...a); })(console.log);
global.fetch = async (u, o) => {
  u = String(u); let body = o && o.body;
  if (body instanceof FormData) { const f = {}; for (const [k, v] of body) f[k] = f[k] ? [].concat(f[k], v) : v; body = f; } else { try { body = JSON.parse(body); } catch (e) { /* 그대로 */ } }
  if (/v2\/voices/.test(u)) return Response.json({ voices: [{ voice_id: "A".repeat(20), name: "Matilda", labels: { use_case: "informative_educational", age: "middle-aged", language: "en" }, category: "premade" }, { voice_id: "B".repeat(20), name: "George", labels: { use_case: "narrative_story", age: "middle_aged", language: "en" }, category: "premade" }] });
  sent.push({ u, body });
  if (/lyria/.test(u)) return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/mpeg", data: Buffer.alloc(100).toString("base64") } }] } }] });
  if (/generateContent/.test(u)) return Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png(imgSize).toString("base64") } }] } }] });
  if (/openai/.test(u)) return Response.json({ data: [{ b64_json: png(2000).toString("base64") }], usage: { input_tokens: 1, output_tokens: 1 } });
  if (/speech-to-text/.test(u)) return Response.json({ text: "t", words, audio_duration_secs: 3600 });
  return new Response(Buffer.alloc(100), { headers: { "character-cost": "1" } });
};
const { callTool } = require("../api/mcp")._internal;
let pass = 0, fail = 0;
const ok = (c, m, d) => { c ? pass++ : fail++; console.log(`${c ? "PASS" : "FAIL"} ${m}${c ? "" : " | " + String(d).slice(0, 400)}`); };
const run = async (n, a) => { sent = []; try { const r = await callTool(n, a, {}); return { t: r.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), r, img: r.content.some((c) => c.type === "image") }; } catch (e) { return { err: e.message, t: e.message }; } };
const size = () => sent[0] && sent[0].body.generationConfig.imageConfig;
const refused = (x, m, re) => ok(x.err && sent.length === 0 && (!re || re.test(x.err)), m, JSON.stringify(x.err) + " 호출 " + sent.length);

(async () => {
  let x;
  const I = "media_generate_image", M = "media_generate_music", V = "media_generate_speech";
  x = await run(I, { prompt: "산", engine: "gemini", image_size: "512" }); ok(size().imageSize === "1K" && /512를 지원하지 않아 1K/.test(x.t), "512 → 1K(4K 아님)", x.t);
  x = await run(I, { prompt: "산", engine: "gemini", gemini_model: "gemini-3.1-flash-image", image_size: "512" }); ok(size().imageSize === "512", "512를 내는 모델은 512", x.t);
  x = await run(I, { prompt: "산", engine: "gemini", gemini_model: "gemini-3.1-flash-lite-image", image_size: "4k" }); ok(size().imageSize === "1K" && /4K를 지원하지 않아 1K/.test(x.t), "큰 크기를 못 내면 그 모델 최대", x.t);
  x = await run(I, { prompt: "산", engine: "gpt", image_size: "512" }); ok(sent[0].body.size === "1024x1024" && /1024px로/.test(x.t), "GPT 512 알림", x.t);
  refused(await run(I, { prompt: "산", aspect_ratio: "16:10" }), "화면비 16:10 거절", /16:9/);
  refused(await run(I, { prompt: "산", image_size: "8K" }), "해상도 8K 거절", /4K/);
  refused(await run(I, { prompt: "산", gemini_model: "gemini-nano-banana-3" }), "모르는 gemini 모델 거절");
  refused(await run(I, { prompt: "산", engine: "gpt", gpt_model: "gpt-image-3", quality: "best" }), "모르는 gpt 모델·품질 거절", /gpt_model.*quality/);
  refused(await run(M, { prompt: "곡", model: "lyria-4" }), "모르는 음원 모델 거절");
  x = await run(I, { prompt: "산", aspect_ratio: "16:9", image_size: "2k", gemini_model: "", quality: null }); ok(size().aspectRatio === "16:9" && size().imageSize === "2K" && !/적용되지/.test(x.t), "정상 요청·빈 값은 그대로", x.t);
  x = await run(I, { prompt: "산", engine: "gemini", quality: "high" }); ok(/적용되지 않은 지정: quality=high/.test(x.t), "gemini에 준 gpt 품질 알림", x.t);
  x = await run(I, { prompt: "산", engine: "gemini", model: "x" }); ok(/없는 인자라 쓰지 않았습니다: model/.test(x.t), "없는 인자 알림", x.t);

  imgSize = 2.5e6; saveFails = 2; x = await run(I, { prompt: "산", engine: "gemini" }); ok(x.img && !x.r.isError && !/위 주소/.test(x.t), "저장 실패 2.5MB는 응답에 실음", x.t);
  imgSize = 3.5e6; saveFails = 2; x = await run(I, { prompt: "산", engine: "gemini" }); ok(!x.img && x.r.isError && /전달하지 못했습니다/.test(x.t) && !/위 주소/.test(x.t), "저장 실패 3.5MB는 오류로", x.t);
  saveFails = 1; x = await run(I, { prompt: "산", engine: "gemini" }); ok(!x.r.isError && /파일 주소/.test(x.t), "한 번 실패는 다시 저장", x.t);
  imgSize = 2000;

  x = await run(M, { prompt: "발라드", lyrics: "내 가사", length_seconds: 60 }); { const p = sent[0].body.contents[0].parts[0].text; ok(/발라드[\s\S]*about 60 seconds[\s\S]*Lyrics:\n내 가사/.test(p) && /정확히 맞추지 않습니다/.test(x.t), "Lyria 가사·길이 전달", p + x.t); }
  x = await run(M, { prompt: "발라드", instrumental: true }); ok(/no vocals/.test(sent[0].body.contents[0].parts[0].text), "Lyria 연주곡 전달", x.t);
  x = await run(M, { prompt: "발라드" }); ok(sent[0].body.contents[0].parts[0].text === "발라드", "Lyria 기본 프롬프트는 그대로", x.t);
  x = await run(M, { prompt: "징글", model: "lyria-3-clip-preview", length_seconds: 10 }); ok(/30초 고정/.test(x.t) && !/about/.test(sent[0].body.contents[0].parts[0].text), "클립 길이 고정 알림", x.t);
  refused(await run(M, { prompt: "발라드", lyrics: "a", instrumental: "true" }), "가사+연주곡 거절");
  refused(await run(M, { prompt: "발라드", engine: "elevenlabs", format: "wav" }), "ElevenLabs 음원 WAV 거절", /MP3/);
  x = await run(M, { prompt: "발라드", engine: "elevenlabs", reference_images: ["https://a/b.png"] }); ok(/참조 이미지는/.test(x.t), "ElevenLabs 음원 참조 이미지 알림", x.t);

  refused(await run(V, { dialogue: [{ voice: "Matilda", text: "안녕" }], model: "eleven_flash_v2_5" }), "대화에 못 쓰는 모델 거절", /eleven_v4/);
  x = await run(V, { dialogue: [{ voice: "Matilda", text: "안녕" }], speed: 1.1, stability: 0.9 }); ok(/적용되지 않은 지정: speed·stability/.test(x.t), "대화의 빠르기 알림", x.t);
  refused(await run(V, { text: "안녕", speed: 2 }), "말 빠르기 2 거절", /0.7~1.2/);
  x = await run(V, { text: "안녕", speed: "1.1", language_code: "ko", model: "eleven_multilingual_v2" }); ok(sent[0].body.voice_settings.speed === 1.1 && /언어 고정을 받지 않아/.test(x.t), "글자로 온 숫자·언어 고정 알림", x.t);
  refused(await run("media_generate_sound_effect", { prompt: "rain", duration_seconds: 60 }), "효과음 60초 거절", /0.5~30/);

  const T = "media_transcribe", W = (n, every, sp) => { const w = []; for (let i = 0; i < n; i++) w.push({ type: "word", text: "말" + i + (every && i % every === every - 1 ? "." : ""), start: i * 6, end: i * 6 + 1, speaker_id: sp && sp(i) }, { type: "spacing", text: " ", start: i * 6 + 1, end: i * 6 + 2 }); return w; };
  const stamps = (t) => (t.match(/^\[\d\d:\d\d:\d\d\]/gm) || []);
  words = W(600, 5); x = await run(T, { source_url: "https://a/b.mp3", diarize: false }); { const st = stamps(x.t), sec = st.map((s) => s.slice(1, 9).split(":").reduce((a, b) => a * 60 + +b, 0)), gap = Math.max(...sec.slice(1).map((v, i) => v - sec[i])); ok(st.length >= 30 && gap <= 126 && (x.t.match(/말\d+/g) || []).length === 600, `긴 녹음 시각 ${st.length}곳, 간격 최대 ${gap}초, 낱말 600개 유지`, x.t); }
  words = W(100, 0); x = await run(T, { source_url: "https://a/b.mp3" }); ok(stamps(x.t).length === 5, `문장부호가 없어도 2분마다(${stamps(x.t).length}곳)`, x.t);
  words = W(6, 3, (i) => (i < 3 ? "speaker_0" : "speaker_1")); x = await run(T, { source_url: "https://a/b.mp3" }); ok(stamps(x.t).length === 2 && /화자0: 말0 말1 말2\./.test(x.t), "짧은 대화는 전과 같음", x.t);
  x = await run(T, { source_url: "https://a/b.mp3", keyterms: Array.from({ length: 150 }, (_, i) => "용어" + i) }); ok(sent[0].body.keyterms.length === 100 && /150개 중 앞 100개/.test(x.t), "고유명사 초과 알림", x.t);
  refused(await run(T, { source_url: "https://a/b.mp3", keyterms: "[깨진" }), "깨진 고유명사 배열 거절");

  x = await run("media_list_voices", { use_case: "narrative story" }); ok(x.r.structuredContent.total === 1 && /George/.test(x.t), "내 목소리 용도 거르기", x.t);
  x = await run("media_list_voices", { age: "middle_aged" }); ok(x.r.structuredContent.total === 2, "연령 표기 차이(middle-aged)", x.t);
  refused(await run("media_usage", { group_by: "weekly" }), "모르는 묶음 거절");
  const rep = U.report; U.report = async () => ({ meta: { 보관_건수: 900 }, rows: Array.from({ length: 200 }, (_, i) => ({ n: i })) });
  x = await run("media_usage", { group_by: "recent", limit: 500 }); ok((x.t.match(/^\| \d+ \|$/gm) || []).length === 200 && /900건 중 최근 200건/.test(x.t), "사용 기록 200행·전체 건수", x.t); U.report = rep;

  // 충전 잔액 — 실제 청구: 2026-12-01 429원, 2027-01-10 100원, 2027-02-01 50원
  const all = [{ date: "2026-12-01", cost: 429 }, { date: "2027-01-10", cost: 100 }, { date: "2027-02-01", cost: 50 }].map((r) => Object.assign({ sku: "a", currency: "KRW" }, r));
  process.env.GEMINI_CREDIT_LEDGER = JSON.stringify({ currency: "KRW", fx: 1333.7, entries: [{ date: "2026-11-30", add: 8000 }] });
  U.cacheGet = async () => null; U.cacheSet = async () => {}; U.sumEstimate = async () => 0;
  const RD = Date;
  for (const [now, want, used] of [["2026-12-27", 7571, true], ["2027-01-15", 7471, true], ["2027-02-02", 7421, true], ["2027-05-02", 7421, false]]) {
    const ms = RD.parse(now + "T05:00:00Z");
    global.Date = class extends RD { constructor(...a) { if (a.length) super(...a); else super(ms); } static now() { return ms; } };
    GB.fetchGeminiCosts = async (since) => { const d = new RD(ms), from = new RD(RD.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)).toISOString().slice(0, 10); return { notReady: false, rows: all.filter((r) => r.date >= (since && since < from ? since : from) && r.date <= now).map((r) => (r.date < from ? Object.assign({}, r, { date: "prior" }) : r)) }; };
    x = await run("media_usage", { group_by: "gemini_actual" }); global.Date = RD;
    const row = x.r.structuredContent.rows[0];
    ok(row.금액 === want && /사용 없음/.test(row.비고) === !used && !/prior/.test(x.t), `충전 잔액 ${now} = ${row.금액}원`, JSON.stringify(row));
  }
  console.log(`통과 ${pass} / 실패 ${fail}`); process.exit(fail ? 1 : 0);
})();

// 미디어 생성 MCP 서버 — 이미지(OpenAI GPT Image·Google Nano Banana)·음원(Google Lyria)
// 새 생성 API는 lib/<회사>.js 하나와 환경변수만 더하면 된다(커넥터 재등록 불필요).
// Vercel 서버리스 함수, 커스텀 JSON-RPC 핸들러(무상태). 구조는 openai-image-mcp와 같다.
// 엔드포인트: POST /api/mcp?k=<게이트키>
// 환경변수: GEMINI_API_KEY, OPENAI_API_KEY, BLOB_READ_WRITE_TOKEN(Blob 연결 시 자동), MEDIA_RETENTION_DAYS(기본 30),
//          KV_REST_API_URL·KV_REST_API_TOKEN(사용 기록 — agent-relay-usage Redis 연결 시 자동),
//          MCP_GATE_KEYS, MCP_GATE_MODE

const G = require("../lib/gemini");
const S = require("../lib/store");
const O = require("../lib/openai");
const U = require("../lib/usage");
const GB = require("../lib/gcpbilling");

const SERVER_INFO = { name: "media-gen-mcp", version: "1.2.0" };
const INLINE_IMAGE_MAX = 1.5 * 1024 * 1024; // 이보다 큰 이미지는 링크로만 준다(응답 크기 보호)

const GATE_KEYS = (process.env.MCP_GATE_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
const GATE_MODE = (process.env.MCP_GATE_MODE || "observe").trim().toLowerCase();

function keyLabel(k) {
  if (!k) return "(none)";
  const m = String(k).match(/^plk_([A-Za-z0-9]+)_/);
  return m ? m[1] : `${String(k).slice(0, 8)}…`;
}

// ── MCP 프로토콜 버전 (openai-image-mcp와 같은 목록 — SDK SUPPORTED_PROTOCOL_VERSIONS와 일치) ──
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05", "2024-10-07"];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
function negotiateProtocolVersion(requested) {
  return SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : LATEST_PROTOCOL_VERSION;
}
function protocolVersionHeaderError(req) {
  const raw = req.headers && req.headers["mcp-protocol-version"];
  const v = Array.isArray(raw) ? raw[0] : raw;
  if (!v || SUPPORTED_PROTOCOL_VERSIONS.includes(v)) return null;
  return {
    jsonrpc: "2.0",
    error: { code: -32000, message: `Bad Request: Unsupported protocol version: ${v} (supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")})` },
    id: null,
  };
}

const IMAGE_MODEL_DESC = Object.entries(G.IMAGE_MODELS)
  .map(([id, m]) => `${id}=${m.label}(${m.sizes.join("·")})`)
  .join(", ");

const TOOLS = [
  {
    name: "media_generate_image",
    title: "이미지 생성 (GPT Image · Google Nano Banana)",
    description:
      "이미지를 만들거나 참조 이미지를 고친다. 엔진 두 가지를 한 도구로 쓴다. " +
      "사용자가 'GPT로'·'구글로'처럼 지정하면 engine에 그대로 넣는다. 지정이 없으면 용도로 고른다: " +
      "engine=gpt — 이미지 안에 글자가 들어가는 그림, 도식·인포그래픽·아이콘·로고, 이미지 한 장의 부분 수정. " +
      "engine=gemini — 사진 같은 이미지, 2K·4K 고해상도, 16:9·21:9 같은 와이드 비율, 참조 이미지 여러 장 합성·일관성(같은 인물·제품). " +
      "두 조건이 겹치면(예: 16:9 도식) 화면비·해상도·참조 이미지 조건이 우선해 gemini로 만든다(gemini도 한글 글자를 그린다). 애매하면 engine=auto(서버가 같은 규칙으로 고르고 고른 이유를 돌려준다). " +
      "결과 파일은 보존기간(기본 30일) 동안 내려받을 수 있는 주소로 저장되고, 1.5MB 이하면 이미지도 함께 돌려준다. 어느 엔진으로 만들었는지 결과에 적혀 있으니 답변에 밝힌다. " +
      "과금 API(호출 1회 = 실제 비용).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "만들 이미지 설명(한국어·영어). 이미지에 넣을 글자는 따옴표로 정확히 적는다. 편집이면 무엇을 어떻게 바꿀지 적는다." },
        engine: { type: "string", enum: ["auto", "gpt", "gemini"], default: "auto", description: "auto=용도 규칙으로 서버가 선택, gpt=OpenAI GPT Image, gemini=Google Nano Banana." },
        aspect_ratio: { type: "string", enum: G.ASPECT_RATIOS, default: "1:1", description: "화면비. PPT 슬라이드 16:9, 세로 포스터 3:4·9:16. GPT는 1:1·3:2·2:3만 그대로 내고 나머지는 가까운 비율로 바꾼다." },
        image_size: { type: "string", enum: G.IMAGE_SIZES, default: "1K", description: "해상도(1K≈1,000~1,400px, 2K≈2,000~2,750px, 4K≈5,500px — 4K는 gemini만). 높을수록 비싸다." },
        reference_images: { type: "array", items: { type: "string" }, description: "참조·편집할 이미지의 http(s) 주소(최대 14장, 장당 7MB). 이 도구가 앞서 돌려준 주소를 넣으면 이어서 고칠 수 있다. auto에서 1장이면 gpt 부분 수정, 2장 이상이면 gemini 합성." },
        gemini_model: { type: "string", enum: Object.keys(G.IMAGE_MODELS), default: G.DEFAULT_IMAGE_MODEL, description: `gemini 모델. ${IMAGE_MODEL_DESC}. 시안·대량은 lite, 최고 품질은 pro.` },
        gpt_model: { type: "string", enum: O.GPT_MODELS, default: "gpt-image-2", description: "gpt 모델." },
        quality: { type: "string", enum: O.GPT_QUALITY, default: "medium", description: "gpt 품질(low가 가장 싸고 빠름)." },
        google_search: { type: "boolean", default: false, description: "gemini에서 구글 검색을 참고해 그린다(실제 장소·최신 정보). 일부 모델만 지원." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "media_generate_music",
    title: "음원 생성 (Google Lyria)",
    description:
      "Google Lyria로 음악을 만든다. lyria-3.5는 보컬·가사가 있는 전곡(보통 1~3분, 길이는 프롬프트로 조절), lyria-3-clip-preview는 30초 클립(배경음·징글). " +
      "가사는 따로 주지 않으면 모델이 만들고, 만든 가사를 함께 돌려준다. 연주곡이면 프롬프트에 'instrumental, no vocals'를 넣는다. " +
      "곡 구성은 [Intro] -> [Verse] -> [Chorus] -> [Outro]처럼 적을 수 있다. 특정 가수 목소리·기존 곡 가사는 안전 필터에 막힌다. " +
      "결과는 보존기간 동안 브라우저에서 바로 재생·내려받을 수 있는 MP3(또는 WAV) 주소로 준다. 생성에 30초~2분. 과금 API(전곡 약 $0.08, 클립 약 $0.04).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "장르·분위기·악기·템포·언어·길이·곡 구성. 직접 쓴 가사를 넣으려면 'Lyrics:' 아래에 적는다." },
        model: { type: "string", enum: Object.keys(G.MUSIC_MODELS), default: G.DEFAULT_MUSIC_MODEL, description: "lyria-3.5=전곡(보컬·가사, WAV·참조 이미지 지원), lyria-3-clip-preview=30초 클립, lyria-3-pro-preview=전곡(구형)." },
        format: { type: "string", enum: ["mp3", "wav"], default: "mp3", description: "파일 형식. wav는 lyria-3.5만(용량이 약 10배)." },
        reference_images: { type: "array", items: { type: "string" }, description: "곡의 영감이 될 이미지 http(s) 주소(lyria-3.5만, 최대 10장)." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "media_usage",
    title: "미디어 생성 사용량·추정 비용",
    description:
      "이 서버로 만든 이미지·음원의 호출 수와 추정 비용을 돌려준다(운영 현황 대시보드용, 조회만 함). " +
      "group_by: summary=이번 달(한국시간) 회사별(OpenAI·Google Gemini) 호출·실패·추정 비용·월말 추정, daily=지난달 1일부터 날짜×회사, models=이번 달 회사×모델, recent=최근 호출 한 건씩(limit, 기본 30). " +
      "비용은 추정이다 — GPT는 응답의 토큰 사용량×공개 단가, Gemini는 1장·1곡 정가표. 실제 청구액은 각 회사 결제 화면이 기준. 기록은 2026-12-01 사용량 기록 배포 이후분, 최근 5,000건까지.",
    inputSchema: {
      type: "object",
      properties: {
        group_by: { type: "string", enum: ["summary", "daily", "models", "recent", "openai_actual", "gemini_actual"], default: "summary", description: "gemini_actual: Google Cloud 결제 내역 BigQuery 내보내기의 Gemini API 실제 청구액(지난달 1일부터 한국시간 날짜×SKU, 결제 통화 — 하루쯤 늦게 반영), openai_actual: OpenAI 조직 Costs API의 실제 청구액(지난달 1일부터 UTC 날짜×항목, 조직 전체 — 이미지 외 사용 포함, 관리자 키 필요)" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 30, description: "recent에서 돌려줄 건수" },
      },
    },
  },
  {
    name: "media_status",
    title: "미디어 생성 서버 상태",
    description: "엔진별 키·경로 설정 여부, 파일 저장소·보존기간, 지금 쓸 수 있는 Gemini 이미지·음원 모델, 저장된 파일 수·용량을 돌려준다(비밀값은 돌려주지 않음). 생성이 실패할 때 먼저 부른다.",
    inputSchema: { type: "object", properties: {} },
  },
];

// 일부 클라이언트는 인자를 문자열로 보낸다(배열은 JSON 문자열) — sys-mcp-server-dev 1-10
function normalizeArgs(a) {
  const out = Object.assign({}, a || {});
  if (typeof out.reference_images === "string") {
    const s = out.reference_images.trim();
    if (s.startsWith("[")) { try { out.reference_images = JSON.parse(s); } catch (e) { out.reference_images = [s]; } }
    else out.reference_images = s ? s.split(/[\s,]+/).filter(Boolean) : [];
  }
  if (!Array.isArray(out.reference_images)) out.reference_images = [];
  if (typeof out.google_search === "string") out.google_search = out.google_search === "true";
  if (out.image_size !== undefined) out.image_size = String(out.image_size).toUpperCase().replace(/^512K?$/, "512");
  return out;
}

const TEXTY = /["“”'‘’「」『』]|도식|다이어그램|인포그래픽|아이콘|로고|차트|그래프|표지|배너|포스터 문구|글자|텍스트|문구|제목|슬로건|diagram|infographic|icon|logo|chart|text|typography|caption|title/i;

// 엔진 고르기 — 사용자가 지정한 값이 우선, 단 GPT가 할 수 없는 조건은 gemini로 돌리고 이유를 남긴다.
function chooseEngine(args) {
  const asked = ["gpt", "gemini"].includes(args.engine) ? args.engine : "auto";
  const gs = O.gptSizeFor(args.aspect_ratio || "1:1", args.image_size || "1K");
  const nRef = args.reference_images.length;
  const needGemini = [];
  if (nRef && !O.directAvailable()) needGemini.push("참조 이미지 편집(GPT 직접 키 없음)");
  if (nRef > 16) needGemini.push("참조 이미지 16장 초과");
  if (args.image_size === "4K") needGemini.push("4K 해상도");
  if (args.google_search === true) needGemini.push("구글 검색 참고");
  if (!O.openaiAvailable()) needGemini.push("GPT 경로 미설정");
  if (asked === "gemini") return { engine: "gemini", reason: "지정(gemini)" };
  if (asked === "gpt") {
    if (needGemini.length) return { engine: "gemini", reason: `gpt로 지정했지만 ${needGemini.join("·")}은(는) gpt 경로가 못 해서 gemini로 만듦` };
    return { engine: "gpt", reason: "지정(gpt)" };
  }
  if (needGemini.length) return { engine: "gemini", reason: `자동 — ${needGemini.join("·")}` };
  if (!gs.exact) return { engine: "gemini", reason: `자동 — 화면비 ${args.aspect_ratio || "1:1"}·${args.image_size || "1K"}는 gemini가 그대로 냄` };
  if (nRef > 1) return { engine: "gemini", reason: "자동 — 참조 이미지 여러 장(합성·일관성)" };
  if (nRef === 1) return { engine: "gpt", reason: "자동 — 이미지 한 장 부분 수정" };
  if (TEXTY.test(String(args.prompt || ""))) return { engine: "gpt", reason: "자동 — 글자·도식류 그림" };
  return { engine: "gemini", reason: "자동 — 일반·사진풍 그림" };
}

function usd(n) {
  return n == null ? "확인 안 됨" : `$${n.toFixed(n < 0.1 ? 4 : 3)}`;
}

async function saveOrNote(buffer, opts) {
  try { return await S.saveMedia(buffer, opts); }
  catch (e) { return { saved: false, reason: `파일 저장 실패: ${e.message}` }; }
}

async function callTool(name, rawArgs, ctx) {
  const args = normalizeArgs(rawArgs);
  ctx = ctx || {};
  if (name === "media_generate_image") {
    const prompt = String(args.prompt || "").trim();
    if (!prompt) throw new Error("prompt는 필수입니다.");
    const pick = chooseEngine(args);
    let r, label, model, dims, priceUsd = null, extra = [];
    try {
    if (pick.engine === "gpt") {
      const gs = O.gptSizeFor(args.aspect_ratio || "1:1", args.image_size || "1K");
      let refs = [];
      if (args.reference_images.length) {
        const inl = await G.fetchReferenceImages(args.reference_images, 16);
        refs = inl.map((x) => ({ mime: x.inline_data.mime_type, buffer: Buffer.from(x.inline_data.data, "base64") }));
      }
      r = await O.generateOpenAIImage({ prompt, model: args.gpt_model, size: gs.size, quality: args.quality, output_format: "png", refs });
      if (refs.length) extra.push(`참조 이미지 ${refs.length}장 사용`);
      label = "OpenAI GPT Image"; model = r.model; dims = G.imageDims(r.buffer);
      if (!gs.exact) extra.push(`GPT는 ${args.aspect_ratio}·${args.image_size}를 그대로 낼 수 없어 ${gs.size}로 만들었습니다.`);
      extra.push(`품질 ${r.quality} · 경로 ${r.route}`);
    } else {
      r = await G.generateImage(Object.assign({}, args, { model: args.gemini_model }));
      label = `Google ${r.label}`; model = r.model; dims = r.dims; priceUsd = r.priceUsd;
      extra.push(`화면비 ${r.aspectRatio} · 해상도 ${r.imageSize}`);
      if (r.refCount) extra.push(`참조 이미지 ${r.refCount}장 사용`);
      if (r.sizeNote) extra.push(r.sizeNote);
      if (r.modelText) extra.push(`모델 메모: ${r.modelText.slice(0, 500)}`);
    }
    } catch (e) {
      await U.logCall({ engine: pick.engine, kind: "image", model: pick.engine === "gpt" ? (args.gpt_model || "gpt-image-2") : (args.gemini_model || G.DEFAULT_IMAGE_MODEL), size: args.image_size || "1K", ok: false, cost: 0, basis: "실패", caller: ctx.caller, err: e.message });
      throw e;
    }
    if (pick.engine === "gpt") priceUsd = r.costUsd;
    {
      const u = r.usage || {};
      await U.logCall({
        engine: pick.engine, kind: "image", model, size: pick.engine === "gpt" ? `${r.size}·${r.quality}` : `${r.imageSize}·${r.aspectRatio}`, ok: true,
        cost: priceUsd == null ? null : priceUsd,
        basis: pick.engine === "gpt" ? (priceUsd == null ? "단가 미확인" : "토큰×단가") : "정가표",
        tin: pick.engine === "gpt" ? (u.input_tokens != null ? u.input_tokens : null) : (u.promptTokenCount != null ? u.promptTokenCount : null),
        tout: pick.engine === "gpt" ? (u.output_tokens != null ? u.output_tokens : null) : (u.candidatesTokenCount != null ? u.candidatesTokenCount : null),
        sec: Math.round(r.seconds * 10) / 10, caller: ctx.caller,
      });
    }
    const ext = r.mimeType === "image/png" ? "png" : r.mimeType === "image/webp" ? "webp" : "jpg";
    const saved = await saveOrNote(r.buffer, { kind: `image-${pick.engine}`, ext, contentType: r.mimeType });
    const lines = [
      `이미지 생성 완료 — ${label} (${model})`,
      `엔진 선택: ${pick.reason}`,
      `크기: ${dims ? `${dims.w}×${dims.h}px` : "확인 안 됨"} · ${Math.round(r.buffer.length / 1024)}KB · ${Math.round(r.seconds * 10) / 10}초`,
      ...extra,
      saved.saved ? `파일 주소: ${saved.url}` : `파일 저장 안 됨: ${saved.reason}`,
      saved.saved ? `내려받기: ${saved.downloadUrl} (보존기한 ${saved.expiresKst}까지, 이후 자동 삭제. 주소를 아는 사람은 열람 가능)` : null,
      pick.engine === "gemini" ? `예상 비용(공식 가격표 기준 추정): ${usd(priceUsd)}` : `예상 비용(토큰 사용량 × 공개 단가 추정): ${usd(priceUsd)}`,
    ].filter(Boolean);
    const content = [{ type: "text", text: lines.join("\n") }];
    if (r.buffer.length <= INLINE_IMAGE_MAX) content.push({ type: "image", data: r.buffer.toString("base64"), mimeType: r.mimeType });
    else content.push({ type: "text", text: `이미지가 ${Math.round(r.buffer.length / 1048576 * 10) / 10}MB라 응답에 싣지 않았습니다. 위 주소로 보세요.` });
    return { content, isError: false };
  }

  if (name === "media_generate_music") {
    let r;
    try { r = await G.generateMusic(args); }
    catch (e) {
      await U.logCall({ engine: "lyria", kind: "music", model: args.model || G.DEFAULT_MUSIC_MODEL, size: String(args.format || "mp3"), ok: false, cost: 0, basis: "실패", caller: ctx.caller, err: e.message });
      throw e;
    }
    {
      const u = r.usage || {};
      await U.logCall({ engine: "lyria", kind: "music", model: r.model, size: `${r.ext}${r.durationSec != null ? "·" + Math.round(r.durationSec) + "초" : ""}`, ok: true, cost: r.priceUsd, basis: "정가표", tin: u.promptTokenCount != null ? u.promptTokenCount : null, tout: u.candidatesTokenCount != null ? u.candidatesTokenCount : null, sec: r.seconds, caller: ctx.caller });
    }
    const saved = await saveOrNote(r.buffer, { kind: "music", ext: r.ext, contentType: r.mimeType });
    const mm = r.durationSec != null ? `${Math.floor(r.durationSec / 60)}분 ${Math.round(r.durationSec % 60)}초` : "확인 안 됨";
    const lines = [
      `음원 생성 완료 — Google ${r.label} (${r.model})`,
      `길이: ${mm} · ${r.ext.toUpperCase()} · ${Math.round(r.buffer.length / 1024)}KB · 생성 ${r.seconds}초`,
      saved.saved ? `파일 주소(브라우저에서 바로 재생): ${saved.url}` : `파일 저장 안 됨: ${saved.reason}`,
      saved.saved ? `내려받기: ${saved.downloadUrl} (보존기한 ${saved.expiresKst}까지, 이후 자동 삭제. 주소를 아는 사람은 열람 가능)` : null,
      `예상 비용(공식 가격표 기준 추정): ${usd(r.priceUsd)}`,
      r.lyrics ? `\n가사·구성(모델이 돌려준 원문):\n${r.lyrics.slice(0, 6000)}` : "가사 없음(연주곡)",
    ].filter(Boolean);
    return { content: [{ type: "text", text: lines.join("\n") }], isError: !saved.saved };
  }

  if (name === "media_status") {
    const status = {
      server: SERVER_INFO,
      engines: {
        gemini: { apiKeyConfigured: !!(process.env.GEMINI_API_KEY || "").trim(), defaultImageModel: G.DEFAULT_IMAGE_MODEL, defaultMusicModel: G.DEFAULT_MUSIC_MODEL, billingExportConfigured: GB.configured() },
        gpt: { apiKeyConfigured: O.directAvailable(), adminKeyConfigured: O.adminAvailable(), pricedModels: Object.keys(O.GPT_PRICES) },
      },
      usageLog: { configured: U.configured(), maxRows: U.MAX_ROWS },
      blobConfigured: S.blobConfigured(),
      retentionDays: S.retentionDays(),
    };
    try { status.geminiModels = await G.listMediaModels(); } catch (e) { status.geminiModelListError = e.message; }
    try { status.storage = await S.cleanupExpired({ dryRun: true }); } catch (e) { status.storageError = e.message; }
    return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }], isError: false };
  }

  if (name === "media_usage") {
    const by = ["summary", "daily", "models", "recent", "openai_actual", "gemini_actual"].includes(args.group_by) ? args.group_by : "summary";
    let out;
    if (by === "openai_actual") {
      const k = new Date(Date.now() + 9 * 3600000), y = k.getUTCFullYear(), m = k.getUTCMonth();
      // 선불 충전 잔액 원장(OPENAI_CREDIT_LEDGER, JSON): [{date:"YYYY-MM-DD"(UTC 하루 시작), balance:그날 시작 잔액}, {date, add:충전액}, …]
      // 잔액 = 기준 잔액 + 그 뒤 충전액 − 기준일 이후 실제 청구액. 잔액 조회 API가 없어 이렇게 센다(자동 충전 꺼짐 — 사용자 확인 2026-12-01).
      let ledger = [];
      try { ledger = JSON.parse(process.env.OPENAI_CREDIT_LEDGER || "[]"); } catch (e) { ledger = []; }
      const base = ledger.filter((x) => x.balance != null).sort((a, b) => (a.date < b.date ? 1 : -1))[0] || null;
      let startMs = Date.UTC(y, m - 1, 1);
      if (base && Date.parse(base.date + "T00:00:00Z") < startMs) startMs = Date.parse(base.date + "T00:00:00Z");
      const start = Math.floor(startMs / 1000);
      // 1시간 캐시 — 대시보드를 열 때마다 OpenAI를 부르지 않고, 조회가 막히면 마지막 값을 쓴다
      let cached = await U.cacheGet("openai_costs"), items, fetchedAt, stale = null;
      if (cached && cached.start === start && Date.now() - cached.at < 3600000) { items = cached.items; fetchedAt = cached.at; }
      else {
        try { items = await O.fetchOrgCosts(start); fetchedAt = Date.now(); await U.cacheSet("openai_costs", { start, at: fetchedAt, items }); }
        catch (e) { if (!cached || cached.start !== start) throw e; items = cached.items; fetchedAt = cached.at; stale = e.message; }
      }
      const month = k.toISOString().slice(0, 7);
      const r4 = (v) => Math.round(v * 10000) / 10000;
      const monthTotal = items.filter((x) => x.date.slice(0, 7) === month).reduce((a, x) => a + x.usd, 0);
      const prevMonth = new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 7);
      const prevTotal = items.filter((x) => x.date.slice(0, 7) === prevMonth).reduce((a, x) => a + x.usd, 0);
      out = { meta: { 기준: "OpenAI 조직 Costs API 실제 청구액(USD, UTC 날짜, 조직 전체 — 이미지 외 사용 포함, 반영 지연 있음)", 조회시각: new Date(fetchedAt + 9 * 3600000).toISOString().slice(0, 16).replace("T", " "), 갱신실패: stale, 이번달: month, "이번 달 합계(USD)": r4(monthTotal), 지난달: prevMonth, "지난달 합계(USD)": r4(prevTotal) },
        rows: items.map((x) => ({ 날짜: x.date, 항목: x.line_item, "청구액(USD)": r4(x.usd), 월: x.date.slice(0, 7) })).sort((a, b) => (a.날짜 < b.날짜 ? -1 : a.날짜 > b.날짜 ? 1 : 0)) };
      out.rows.unshift({ 날짜: "", 항목: "(이번 달 합계)", "청구액(USD)": r4(monthTotal), 월: month });
      if (base) {
        const adds = ledger.filter((x) => x.add != null && x.date >= base.date).reduce((a, x) => a + Number(x.add), 0);
        const spent = items.filter((x) => x.date >= base.date).reduce((a, x) => a + x.usd, 0);
        const bal = Number(base.balance) + adds - spent;
        const dom = k.getUTCDate(), perDay = monthTotal / dom;
        let runout = null;
        if (perDay > 0) runout = new Date(Date.now() + 9 * 3600000 + bal / perDay * 86400000).toISOString().slice(0, 10);
        out.meta["남은 충전 잔액(USD)"] = r4(bal);
        out.meta["잔액 기준"] = `${base.date} 시작 잔액 $${base.balance} + 이후 충전 $${r4(adds)} − 이후 실제 청구 $${r4(spent)}`;
        // 충전액 합(막대의 세로선): 원장의 charge(과거 충전, 크레딧 금액) + 기준일 뒤 add
        const charged = ledger.filter((x) => x.charge != null).reduce((a, x) => a + Number(x.charge), 0) + adds;
        out.rows.unshift({ 날짜: "", 항목: "(남은 충전 잔액)", "청구액(USD)": r4(bal), "충전액(USD)": charged ? r4(charged) : null, "결제액(USD)": (() => { const pd = ledger.filter((x) => x.paid != null).reduce((a, x) => a + Number(x.paid), 0); return pd ? r4(pd) : null; })(), "누적 사용(USD)": charged ? r4(charged - bal) : null, 월: month, 비고: (runout ? `이번 달 하루 평균 $${r4(perDay)}로 쓰면 ${runout}쯤 소진` : "이번 달 사용 없음") + ` · 기준 ${base.date} 잔액 $${base.balance}${adds ? ` + 충전 $${r4(adds)}` : ""}` });
      }
    } else if (by === "gemini_actual") {
      const k = new Date(Date.now() + 9 * 3600000), month = k.toISOString().slice(0, 7);
      let cached = await U.cacheGet("gemini_costs"), res, fetchedAt, stale = null;
      if (cached && cached.month === month && Date.now() - cached.at < 3600000) { res = cached.res; fetchedAt = cached.at; }
      else {
        try { res = await GB.fetchGeminiCosts(); fetchedAt = Date.now(); await U.cacheSet("gemini_costs", { month, at: fetchedAt, res }); }
        catch (e) { if (!cached || cached.month !== month) throw e; res = cached.res; fetchedAt = cached.at; stale = e.message; }
      }
      const r2 = (v) => Math.round(v * 100) / 100;
      const net = (x) => x.cost; // 크레딧 차감 전 사용액 — 선불 충전금이 결제 내역에 크레딧으로 잡히면 차감 후 금액은 0이 되므로
      const cur = res.rows.filter((x) => x.date.slice(0, 7) === month);
      const currency = (res.rows[0] && res.rows[0].currency) || "";
      const total = cur.reduce((a, x) => a + net(x), 0);
      out = { meta: { 기준: "Google Cloud 결제 내역 BigQuery 내보내기(Standard usage cost) — Gemini API 사용액(크레딧 차감 전), 한국시간 날짜, 하루쯤 늦게 반영", 상태: res.notReady ? "내보내기 데이터가 아직 없음(켠 뒤 첫 데이터까지 몇 시간~5일)" : "정상", 통화: currency, 조회시각: new Date(fetchedAt + 9 * 3600000).toISOString().slice(0, 16).replace("T", " "), 갱신실패: stale, 이번달: month, "이번 달 합계": r2(total) },
        rows: [{ 날짜: "", 항목: "(이번 달 합계)", 금액: res.notReady ? null : r2(total), 통화: currency, 월: month, 상태: res.notReady ? "데이터 대기" : "정상" }]
          .concat(res.rows.map((x) => ({ 날짜: x.date, 항목: x.sku, 금액: r2(net(x)), 통화: x.currency, 월: x.date.slice(0, 7), 상태: "정상" }))) };
      // 선불 충전 잔액(GEMINI_CREDIT_LEDGER JSON): {currency:"KRW", fx:원/달러, entries:[{date:KST 날짜, add:충전액}], snapshot:{at:ISO, balance:화면 잔액}}
      // 결제 내역이 들어오면 충전 합 − 첫 충전일 이후 실제 청구, 아직이면 화면 잔액 − 그 뒤 서버 추정 비용 × 환율.
      let gl = null;
      try { gl = JSON.parse(process.env.GEMINI_CREDIT_LEDGER || "null"); } catch (e) { gl = null; }
      if (gl && Array.isArray(gl.entries) && gl.entries.length) {
        const fx = Number(gl.fx) || 0, first = gl.entries.map((x) => x.date).sort()[0];
        const adds = gl.entries.reduce((a, x) => a + Number(x.add || 0), 0);
        let bal, basis;
        if (!res.notReady) {
          const spent = res.rows.filter((x) => x.date >= first).reduce((a, x) => a + net(x), 0);
          bal = adds - spent; basis = `충전 합 ${Math.round(adds)} − ${first} 이후 실제 청구 ${Math.round(spent)}(결제 내역)`;
        } else if (gl.snapshot && fx) {
          const est = await U.sumEstimate(["gemini", "lyria"], gl.snapshot.at);
          const later = gl.entries.filter((x) => x.date > new Date(Date.parse(gl.snapshot.at) + 9 * 3600000).toISOString().slice(0, 10)).reduce((a, x) => a + Number(x.add || 0), 0);
          bal = Number(gl.snapshot.balance) + later - est * fx;
          basis = `화면 잔액 ${gl.snapshot.balance}(${new Date(Date.parse(gl.snapshot.at) + 9 * 3600000).toISOString().slice(0, 16).replace("T", " ")}) − 그 뒤 서버 추정 $${r2(est)} × ${fx}원(결제 내역 들어오기 전 임시 계산)`;
        }
        if (bal != null) {
          const estMonthUsd = await U.sumEstimate(["gemini", "lyria"], new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), 1) - 9 * 3600000).toISOString());
          const perDay = fx ? estMonthUsd * fx / k.getUTCDate() : 0;
          const runout = perDay > 0 ? new Date(Date.now() + 9 * 3600000 + bal / perDay * 86400000).toISOString().slice(0, 10) : null;
          out.meta["남은 충전 잔액"] = Math.round(bal);
          out.meta["잔액 기준"] = basis;
          out.rows.unshift({ 날짜: "", 항목: "(남은 충전 잔액)", 금액: Math.round(bal), 충전액: Math.round(adds), "누적 사용": Math.round(adds - bal), 통화: gl.currency || "KRW", 월: month, 상태: "정상", 환율: fx || null, 비고: (runout ? `이번 달 하루 평균(추정)으로 쓰면 ${runout}쯤 소진` : "이번 달 사용 없음") + ` · ${basis}` });
        }
      }
    } else out = await U.report(by, { limit: args.limit });
    const rows = out.rows || [];
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const md = [`미디어 생성 사용량 — ${by} (${rows.length}행, ${by === "openai_actual" ? "OpenAI 실제 청구액" : by === "gemini_actual" ? "Gemini 실제 청구액" : "비용은 추정"})`];
    if (cols.length) {
      md.push("| " + cols.join(" | ") + " |", "|" + cols.map(() => "---").join("|") + "|");
      rows.slice(0, 60).forEach((r) => md.push("| " + cols.map((c) => (r[c] == null ? "" : String(r[c]).replace(/\|/g, "/"))).join(" | ") + " |"));
    } else md.push("기록 없음");
    return { content: [{ type: "text", text: md.join("\n") }], structuredContent: Object.assign({ group_by: by }, out), isError: false };
  }

  const err = new Error(`알 수 없는 도구입니다: ${name}`);
  throw err;
}

async function handleRpc(payload, ctx) {
  const { id = null, method, params } = payload || {};
  switch (method) {
    case "initialize":
      return { jsonrpc: "2.0", id, result: { protocolVersion: negotiateProtocolVersion(params && params.protocolVersion), capabilities: { tools: {} }, serverInfo: SERVER_INFO } };
    case "ping":
      return { jsonrpc: "2.0", id, result: {} };
    case "tools/list":
      return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
    case "tools/call": {
      const name = params && params.name;
      if (!TOOLS.some((t) => t.name === name)) return { jsonrpc: "2.0", id, error: { code: -32602, message: `알 수 없는 도구입니다: ${name}` } };
      try {
        return { jsonrpc: "2.0", id, result: await callTool(name, (params && params.arguments) || {}, ctx) };
      } catch (e) {
        console.log(`[tool] ${name} failed: ${e.message}`);
        return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `실패: ${e.message}` }], isError: true } };
      }
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `지원하지 않는 method입니다: ${method}` } };
  }
}

module.exports = async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, mcp-protocol-version");
  if (req.method === "OPTIONS") { res.status(204).end(); return; }

  // ─── 접근 게이트(sys-mcp-gatekey 2-2) — 호출 1회가 곧 과금이라 기본 차단 ───
  let caller = "(none)";
  {
    let gk = (req.query && req.query.k) || null;
    if (!gk) { try { gk = new URL(req.url, "http://localhost").searchParams.get("k"); } catch (e) { gk = null; } }
    const allowed = GATE_KEYS.length === 0 || (!!gk && GATE_KEYS.includes(gk));
    caller = keyLabel(gk);
    console.log(`[gate] mode=${GATE_MODE} caller=${caller} allowed=${allowed}`);
    if (!allowed && GATE_MODE === "enforce") {
      res.status(401).json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "접근 권한이 없습니다. 발급받은 게이트키가 포함된 주소(…/api/mcp?k=<발급키>)로 호출하세요." } });
      return;
    }
  }

  const pvError = protocolVersionHeaderError(req);
  if (pvError) { res.status(400).json(pvError); return; }

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST, OPTIONS");
    res.status(405).json({ error: "이 엔드포인트는 POST만 지원합니다 (stateless JSON-RPC)." });
    return;
  }

  let body = req.body;
  if (!body || typeof body === "string") {
    try { body = JSON.parse(body || "{}"); } catch (e) { res.status(400).json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); return; }
  }
  if (!Array.isArray(body) && typeof (body && body.method) === "string" && body.method.startsWith("notifications/")) {
    res.status(202).end();
    return;
  }
  try {
    if (Array.isArray(body)) res.status(200).json(await Promise.all(body.map((b) => handleRpc(b, { caller }))));
    else res.status(200).json(await handleRpc(body, { caller }));
  } catch (err) {
    res.status(500).json({ jsonrpc: "2.0", id: (body && body.id) || null, error: { code: -32000, message: err.message } });
  }
};

module.exports._internal = { callTool, handleRpc, TOOLS, chooseEngine, normalizeArgs };

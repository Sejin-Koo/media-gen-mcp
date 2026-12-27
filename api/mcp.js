// 미디어 생성 MCP 서버 — 이미지(OpenAI GPT Image·Google Nano Banana)·음원(Google Lyria·ElevenLabs)·음성·효과음·받아쓰기(ElevenLabs)
// 새 생성 API는 lib/<회사>.js 하나와 환경변수만 더하면 된다(커넥터 재등록 불필요).
// Vercel 서버리스 함수, 커스텀 JSON-RPC 핸들러(무상태). 구조는 openai-image-mcp와 같다.
// 엔드포인트: POST /api/mcp?k=<게이트키>
// 환경변수: GEMINI_API_KEY, OPENAI_API_KEY, ELEVENLABS_API_KEY, BLOB_READ_WRITE_TOKEN(Blob 연결 시 자동), MEDIA_RETENTION_DAYS(기본 30),
//          KV_REST_API_URL·KV_REST_API_TOKEN(사용 기록 — agent-relay-usage Redis 연결 시 자동),
//          MCP_GATE_KEYS, MCP_GATE_MODE,
//          MCP_TOOL_KEYS(도구 제한 키 — "키@도구+도구,키@도구". 이 키는 적힌 도구만 목록에 보이고 부를 수 있다.
//          업무 에이전트 중계 서버가 받아쓰기(media_transcribe)만 쓰게 하려고 둠 — 2026-12-19 사용자 결정. 생성 도구는 본인 키만)

const G = require("../lib/gemini");
const S = require("../lib/store");
const O = require("../lib/openai");
const U = require("../lib/usage");
const GB = require("../lib/gcpbilling");
const E = require("../lib/elevenlabs");

const SERVER_INFO = { name: "media-gen-mcp", version: "1.5.0" };
const INLINE_IMAGE_MAX = 1.5 * 1024 * 1024; // 이보다 큰 이미지는 링크로만 준다(응답 크기 보호)
const INLINE_IMAGE_RESCUE = 3 * 1024 * 1024; // 저장에 실패했을 때는 여기까지 응답에 싣는다(함수 응답 한도 4.5MB, base64 4/3배)
const USAGE_TABLE_MAX = 200; // media_usage 글 표에 싣는 행 수(전체는 structuredContent)

const GATE_KEYS = (process.env.MCP_GATE_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean);
const GATE_MODE = (process.env.MCP_GATE_MODE || "observe").trim().toLowerCase();
// 도구 제한 키: { 키: [도구 이름…] }. MCP_GATE_KEYS에 같은 키가 있으면 전체 허용이 우선한다
const TOOL_KEYS = (process.env.MCP_TOOL_KEYS || "").split(",").map((s) => s.trim()).filter(Boolean).reduce((m, e) => {
  const i = e.indexOf("@");
  if (i > 0) m[e.slice(0, i)] = e.slice(i + 1).split("+").map((t) => t.trim()).filter(Boolean);
  return m;
}, {});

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
    title: "음원 생성 (Google Lyria · ElevenLabs Music)",
    description:
      "음악을 만든다. engine=lyria(기본) 또는 elevenlabs(ElevenLabs Music — 유료 플랜 전용, 무료 플랜이면 402로 거절됨; 길이 3초~10분을 length_seconds로 정확히 지정, 가사 직접 지정 가능). Google Lyria로 음악을 만든다. lyria-3.5는 보컬·가사가 있는 전곡(보통 1~3분, 길이는 프롬프트로 조절), lyria-3-clip-preview는 30초 클립(배경음·징글). " +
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
        engine: { type: "string", enum: ["lyria", "elevenlabs"], default: "lyria", description: "lyria=Google Lyria, elevenlabs=ElevenLabs Music(유료 플랜 필요)." },
        elevenlabs_model: { type: "string", enum: E.MUSIC_MODELS, default: E.DEFAULT_MUSIC_MODEL, description: "engine=elevenlabs일 때 모델." },
        length_seconds: { type: "number", minimum: 3, maximum: 600, description: "곡 길이(초). elevenlabs는 그대로 맞추고, lyria는 프롬프트에 글로 넣어 대략만 맞는다(30초 클립 모델은 고정). 없으면 모델이 정한다." },
        instrumental: { type: "boolean", default: false, description: "연주곡으로(보컬 없음). lyria는 프롬프트에 글로 넣는다. lyrics와 함께 쓸 수 없다." },
        lyrics: { type: "string", description: "쓸 가사. lyria는 프롬프트의 Lyrics: 아래에 넣는다." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "media_generate_speech",
    title: "음성 합성 (ElevenLabs — 낭독·여러 목소리 대화)",
    description:
      "ElevenLabs로 글을 사람 목소리로 읽은 음성 파일(MP3·WAV)을 만든다. 한 목소리 낭독은 text, 여러 사람 대화(팟캐스트·역할극)는 dialogue에 [{voice, text}]를 순서대로 넣는다(서로 다른 목소리 최대 10개). " +
      "voice는 목소리 이름(예: Matilda, Brian, Alice) 또는 voice_id — 모르면 media_list_voices로 찾는다. 기본 목소리 Matilda. 다국어 모델이라 기본 목소리도 한국어를 읽는다. " +
      "모델: eleven_v4(기본, 최신), eleven_v4_turbo·eleven_flash_v2_5(빠르고 크레딧 절반), eleven_v3([whispers]·[laughs] 같은 감정 태그), eleven_multilingual_v2. " +
      "구독 크레딧을 쓴다(대략 글자 1자 = 1크레딧, 절반 모델은 0.5). 무료 플랜은 월 10,000크레딧·비상업 용도·공개 시 ElevenLabs 표기 필요, 라이브러리(공유) 목소리는 API로 못 쓴다. " +
      "결과는 보존기간 동안 재생·내려받을 수 있는 주소로 준다.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "읽을 글(한 목소리). dialogue를 주면 무시한다." },
        dialogue: { type: "array", items: { type: "object", properties: { voice: { type: "string" }, text: { type: "string" } }, required: ["text"] }, description: "여러 목소리 대화. [{\"voice\":\"Brian\",\"text\":\"안녕하세요\"},{\"voice\":\"Alice\",\"text\":\"반갑습니다\"}]" },
        voice: { type: "string", description: "text 낭독에 쓸 목소리 이름 또는 voice_id(기본 Matilda)." },
        model: { type: "string", enum: Object.keys(E.TTS_MODELS), default: E.DEFAULT_TTS_MODEL, description: "음성 모델. dialogue는 eleven_v4·eleven_v3만." },
        language_code: { type: "string", description: "언어 고정(ISO 639-1, 예: ko, en). 보통 비워 두면 글을 보고 고른다." },
        speed: { type: "number", minimum: 0.7, maximum: 1.2, description: "말 빠르기(1.0 보통). text 낭독만." },
        stability: { type: "number", minimum: 0, maximum: 1, description: "낮을수록 감정 폭이 크고, 높을수록 일정하다(기본 0.5). text 낭독만." },
        similarity_boost: { type: "number", minimum: 0, maximum: 1, description: "원래 목소리를 얼마나 닮게(기본 0.75). text 낭독만." },
        style: { type: "number", minimum: 0, maximum: 1, description: "말투 과장(기본 0). text 낭독만." },
        format: { type: "string", enum: ["mp3", "wav"], default: "mp3", description: "wav는 44.1kHz(Pro 미만 요금제면 24kHz로 만든다)." },
        seed: { type: "integer", description: "같은 값이면 비슷한 결과(보장 안 됨)." },
      },
    },
  },
  {
    name: "media_generate_sound_effect",
    title: "효과음 생성 (ElevenLabs)",
    description:
      "ElevenLabs로 설명한 효과음·환경음(문 닫는 소리, 박수, 빗소리, 알림음, 화면 전환음 등)을 만든다. 0.5~30초. " +
      "duration_seconds를 주면 1초당 약 20크레딧, 비워 두면 모델이 길이를 정하고 약 100크레딧이 든다(2026-12-10 실측) — 길이를 정해 주는 편이 싸다. loop=true면 이어 붙여 반복 재생할 수 있게 만든다. 영어 설명이 더 정확하다. " +
      "구독 크레딧을 쓴다(무료 플랜은 비상업 용도).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "만들 소리 설명(영어 권장, 예: 'glass shattering on concrete floor')." },
        duration_seconds: { type: "number", minimum: 0.5, maximum: 30, description: "길이(초). 비우면 모델이 정한다." },
        loop: { type: "boolean", default: false, description: "끊김 없이 반복되는 소리로." },
        prompt_influence: { type: "number", minimum: 0, maximum: 1, description: "설명을 얼마나 그대로 따를지(기본 0.3, 높을수록 덜 다양함)." },
        model: { type: "string", enum: E.SFX_MODELS, default: E.DEFAULT_SFX_MODEL, description: "효과음 모델." },
        format: { type: "string", enum: ["mp3", "wav"], default: "mp3", description: "파일 형식." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "media_transcribe",
    title: "받아쓰기 (ElevenLabs Scribe — 음성·영상 → 글)",
    description:
      "음성·영상 파일 주소를 받아 글로 받아쓴다(화자 구분·시각 포함). 이 서버가 만든 음성 주소, 공개 파일 주소, 유튜브 주소를 넣을 수 있다(로그인이 필요한 주소는 안 됨). " +
      "결과 전문은 .txt 파일 주소로도 준다. 회의록을 만들 때는 받아쓴 글을 바탕으로 정리한다. 구독 크레딧을 쓴다(2초 음성 1크레딧 실측).",
    inputSchema: {
      type: "object",
      properties: {
        source_url: { type: "string", description: "음성·영상 파일 또는 유튜브 등 동영상의 http(s) 주소." },
        language_code: { type: "string", description: "언어(예: ko, en). 비우면 자동 판별." },
        diarize: { type: "boolean", default: true, description: "화자 구분." },
        num_speakers: { type: "integer", minimum: 1, maximum: 32, description: "최대 화자 수(알면 넣는다)." },
        keyterms: { type: "array", items: { type: "string" }, description: "잘 알아듣게 할 고유명사·전문용어(예: 포니링크, 링크아이)." },
        tag_audio_events: { type: "boolean", default: false, description: "(웃음)·(박수) 같은 소리 표시." },
        model: { type: "string", enum: E.STT_MODELS, default: E.DEFAULT_STT_MODEL, description: "받아쓰기 모델." },
      },
      required: ["source_url"],
    },
  },
  {
    name: "media_list_voices",
    title: "목소리 찾기 (ElevenLabs)",
    description:
      "media_generate_speech에 쓸 목소리를 찾는다(크레딧을 쓰지 않음). scope=mine(기본) — 계정에서 바로 쓸 수 있는 기본·내 목소리. scope=library — 공유 목소리 라이브러리 검색(한국어 원어민 목소리는 language=ko) — 무료 플랜은 API로 못 쓰고 유료 플랜이면 voice_id로 쓴다. 미리듣기 주소를 함께 준다.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["mine", "library"], default: "mine", description: "mine=바로 쓸 수 있는 목소리, library=공유 라이브러리." },
        search: { type: "string", description: "이름·설명·특징 검색어(예: calm, narration, news)." },
        language: { type: "string", description: "언어 코드(예: ko, en)." },
        gender: { type: "string", enum: ["male", "female", "neutral"], description: "성별." },
        age: { type: "string", enum: ["young", "middle_aged", "old"], description: "연령대." },
        use_case: { type: "string", description: "용도(예: narrative_story, conversational, informative_educational, advertisement)." },
        page_size: { type: "integer", minimum: 1, maximum: 100, default: 30, description: "돌려줄 수." },
      },
    },
  },
  {
    name: "media_usage",
    title: "미디어 생성 사용량·추정 비용",
    description:
      "이 서버로 만든 이미지·음원의 호출 수와 추정 비용을 돌려준다(운영 현황 대시보드용, 조회만 함). " +
      "group_by: summary=이번 달(한국시간) 회사별(OpenAI·Google Gemini) 호출·실패·추정 비용·월말 추정, daily=지난달 1일부터 날짜×회사, models=이번 달 회사×모델, recent=최근 호출 한 건씩(limit, 기본 30). " +
      "비용은 추정이다 — GPT는 응답의 토큰 사용량×공개 단가, Gemini는 1장·1곡 정가표, ElevenLabs는 구독 크레딧(추가 비용 0, 크레딧 열에 차감량). 실제 청구액은 각 회사 결제 화면이 기준. elevenlabs_actual=ElevenLabs 구독 등급·이번 주기 사용·남은 크레딧·초기화 시각. 기록은 2026-12-01 사용량 기록 배포 이후분, 최근 5,000건까지.",
    inputSchema: {
      type: "object",
      properties: {
        group_by: { type: "string", enum: ["summary", "daily", "models", "recent", "openai_actual", "gemini_actual", "elevenlabs_actual", "cloud_actual"], default: "summary", description: "cloud_actual: 구글 클라우드 변환 서버(Cloud Run hwp-render — 한글 쪽 그림·Office 대체 변환)의 Cloud Run·Cloud Build·Artifact Registry 실제 사용량(가격 단위)·청구액·무료 등급 크레딧(이번 달·지난달, 한국시간 월, 결제 내역 내보내기 — 하루쯤 늦게 반영)과 Cloud Run 무료 등급(요청 기반 결제: CPU 180,000 vCPU초·메모리 360,000 GiB초·요청 200만 건/월) 대비 사용률, elevenlabs_actual: ElevenLabs 구독 크레딧(사용·한도·남은 양·다음 초기화 한국시간 — 크레딧을 쓰지 않는 조회), gemini_actual: Google Cloud 결제 내역 BigQuery 내보내기의 Gemini API 실제 청구액(지난달 1일부터 한국시간 날짜×SKU, 결제 통화 — 하루쯤 늦게 반영), openai_actual: OpenAI 조직 Costs API의 실제 청구액(지난달 1일부터 UTC 날짜×항목, 조직 전체 — 이미지 외 사용 포함, 관리자 키 필요)" },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 30, description: "recent에서 돌려줄 건수" },
      },
    },
  },
  {
    name: "media_status",
    title: "미디어 생성 서버 상태",
    description: "엔진별 키·경로 설정 여부(ElevenLabs는 구독 등급·남은 크레딧 포함), 파일 저장소·보존기간, 지금 쓸 수 있는 Gemini 이미지·음원 모델, 저장된 파일 수·용량을 돌려준다(비밀값은 돌려주지 않음). 생성이 실패할 때 먼저 부른다.",
    inputSchema: { type: "object", properties: {} },
  },
];

// 일부 클라이언트는 인자를 문자열로 보낸다(배열은 JSON 문자열) — sys-mcp-server-dev 1-10
function normalizeArgs(a) {
  const out = {};
  for (const [k, v] of Object.entries(a || {})) if (v !== null && v !== undefined && v !== "") out[k] = v; // 빈 값은 안 준 것으로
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

// 과금 전에 값부터 본다(1.5.0) — 목록에 없는 화면비·해상도·모델은 거절한다. 전에는 기본값으로 바꿔 만들고 과금됐다.
// 숫자 범위는 생성·받아쓰기 도구에서만 거절하고, 무료 조회 도구는 각자 범위 안으로 맞춘다.
const FREE_TOOLS = ["media_list_voices", "media_usage", "media_status"];
function validateArgs(name, args) {
  const tool = TOOLS.find((t) => t.name === name);
  const props = (tool && tool.inputSchema.properties) || {};
  const bad = [], notes = [];
  for (const [k, v] of Object.entries(args)) {
    const p = props[k];
    if (!p) { if (!k.startsWith("_") && !(k === "reference_images" && !v.length)) notes.push(`이 도구에 없는 인자라 쓰지 않았습니다: ${k}`); continue; }
    if (p.enum) {
      const hit = p.enum.find((e) => e.toLowerCase() === String(v).trim().toLowerCase());
      if (hit === undefined) bad.push(`${k}=${v} (쓸 수 있는 값: ${p.enum.join(", ")})`);
      else args[k] = hit;
    } else if ((p.type === "number" || p.type === "integer") && !FREE_TOOLS.includes(name)) {
      const n = Number(v);
      if (!Number.isFinite(n) || (p.minimum != null && n < p.minimum) || (p.maximum != null && n > p.maximum)) {
        bad.push(`${k}=${v}${p.minimum != null && p.maximum != null ? ` (범위: ${p.minimum}~${p.maximum})` : " (숫자를 넣으세요)"}`);
      } else args[k] = n;
    }
  }
  if (bad.length) throw new Error(`지원하지 않는 값입니다${FREE_TOOLS.includes(name) ? "" : "(만들지 않았고 비용도 들지 않았습니다)"}: ${bad.join(" / ")}`);
  return notes;
}
// 고른 엔진이 쓰지 않는 지정 — 기본값과 다를 때만 알린다
function unusedNote(name, args, keys, why) {
  const props = TOOLS.find((t) => t.name === name).inputSchema.properties;
  const list = keys.filter((k) => args[k] !== undefined && args[k] !== props[k].default);
  return list.length ? `적용되지 않은 지정: ${list.map((k) => `${k}=${args[k]}`).join(", ")} — ${why}` : null;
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

// 이미 과금된 결과라 저장이 실패하면 한 번 더 해 본다
async function saveOrNote(buffer, opts) {
  let err;
  for (let i = 0; i < 2; i++) {
    try { return await S.saveMedia(buffer, opts); }
    catch (e) { err = e; if (i === 0) await new Promise((r) => setTimeout(r, 800)); }
  }
  return { saved: false, reason: `파일 저장 실패(두 번 시도): ${err.message}` };
}

// ElevenLabs 호출 기록 — 구독 크레딧이라 호출당 추가 비용은 0으로 적고, 차감 크레딧은 cr에 남긴다.
async function logEleven(rec) {
  await U.logCall(Object.assign({ engine: "elevenlabs", cost: 0, basis: rec.ok ? "구독 크레딧" : "실패" }, rec, { cr: rec.credits != null ? rec.credits : null, credits: undefined }));
}

// 음성·효과음·음원 결과 공통 응답
async function audioResult(r, { title, kind, extra }) {
  const saved = await saveOrNote(r.buffer, { kind, ext: r.ext, contentType: r.mimeType });
  const d = r.durationSec;
  const lines = [
    saved.saved ? title : `${title} — 그러나 파일을 저장하지 못해 전달하지 못했습니다`,
    `길이: ${d != null ? (d >= 60 ? `${Math.floor(d / 60)}분 ${Math.round(d % 60)}초` : `${Math.round(d * 10) / 10}초`) + (r.ext === "mp3" ? "(추정)" : "") : "확인 안 됨"} · ${r.ext.toUpperCase()} · ${Math.round(r.buffer.length / 1024)}KB · 생성 ${Math.round(r.seconds * 10) / 10}초`,
    ...(extra || []).filter(Boolean),
    r.formatNote || null,
    ...(r.notes || []),
    saved.saved ? `파일 주소(브라우저에서 바로 재생): ${saved.url}` : `파일 저장 안 됨: ${saved.reason}`,
    saved.saved ? `내려받기: ${saved.downloadUrl} (보존기한 ${saved.expiresKst}까지, 이후 자동 삭제. 주소를 아는 사람은 열람 가능)` : null,
    "비용: ElevenLabs 구독 크레딧에서 차감(무료 플랜 결과물은 비상업 용도로만 쓰고, 공개할 때 ElevenLabs를 표기해야 함).",
  ].filter(Boolean);
  return { content: [{ type: "text", text: lines.join("\n") }], isError: !saved.saved };
}

async function callTool(name, rawArgs, ctx) {
  const args = normalizeArgs(rawArgs);
  ctx = ctx || {};
  const argNotes = validateArgs(name, args);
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
      extra.push(unusedNote(name, args, ["gemini_model"], "GPT로 만들었습니다"));
      if (args.image_size === "512") extra.push("GPT는 512를 낼 수 없어 1024px로 만들었습니다.");
      label = "OpenAI GPT Image"; model = r.model; dims = G.imageDims(r.buffer);
      if (!gs.exact) extra.push(`GPT는 ${args.aspect_ratio}·${args.image_size}를 그대로 낼 수 없어 ${gs.size}로 만들었습니다.`);
      extra.push(`품질 ${r.quality} · 경로 ${r.route}`);
    } else {
      r = await G.generateImage(Object.assign({}, args, { model: args.gemini_model }));
      label = `Google ${r.label}`; model = r.model; dims = r.dims; priceUsd = r.priceUsd;
      extra.push(`화면비 ${r.aspectRatio} · 해상도 ${r.imageSize}`);
      if (r.refCount) extra.push(`참조 이미지 ${r.refCount}장 사용`);
      if (r.sizeNote) extra.push(r.sizeNote);
      extra.push(unusedNote(name, args, ["gpt_model", "quality"], "Gemini로 만들었습니다"));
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
    const inline = r.buffer.length <= (saved.saved ? INLINE_IMAGE_MAX : INLINE_IMAGE_RESCUE);
    const delivered = saved.saved || inline;
    const lines = [
      delivered ? `이미지 생성 완료 — ${label} (${model})` : `이미지를 만들었지만 전달하지 못했습니다 — ${label} (${model}). 비용은 들었습니다. 저장소를 확인한 뒤(media_status) 다시 만드세요.`,
      `엔진 선택: ${pick.reason}`,
      `크기: ${dims ? `${dims.w}×${dims.h}px` : "확인 안 됨"} · ${Math.round(r.buffer.length / 1024)}KB · ${Math.round(r.seconds * 10) / 10}초`,
      ...extra, ...argNotes,
      saved.saved ? `파일 주소: ${saved.url}` : `파일 저장 안 됨: ${saved.reason}`,
      saved.saved ? `내려받기: ${saved.downloadUrl} (보존기한 ${saved.expiresKst}까지, 이후 자동 삭제. 주소를 아는 사람은 열람 가능)` : null,
      pick.engine === "gemini" ? `예상 비용(공식 가격표 기준 추정): ${usd(priceUsd)}` : `예상 비용(토큰 사용량 × 공개 단가 추정): ${usd(priceUsd)}`,
    ].filter(Boolean);
    const content = [{ type: "text", text: lines.join("\n") }];
    if (inline) content.push({ type: "image", data: r.buffer.toString("base64"), mimeType: r.mimeType });
    else content.push({ type: "text", text: `이미지가 ${Math.round(r.buffer.length / 1048576 * 10) / 10}MB라 응답에 싣지 않았습니다.${saved.saved ? " 위 주소로 보세요." : ""}` });
    return { content, isError: !delivered };
  }

  if (name === "media_generate_music" && args.lyrics && (args.instrumental === true || args.instrumental === "true")) {
    throw new Error("가사(lyrics)와 연주곡(instrumental)은 함께 쓸 수 없습니다(만들지 않았고 비용도 들지 않았습니다). 하나만 넣으세요.");
  }

  if (name === "media_generate_music" && args.engine === "elevenlabs") {
    let r;
    try { r = await E.music(args); }
    catch (e) { await logEleven({ kind: "music", model: args.elevenlabs_model || E.DEFAULT_MUSIC_MODEL, size: "mp3", ok: false, caller: ctx.caller, err: e.message }); throw e; }
    await logEleven({ kind: "music", model: r.model, size: `mp3${r.durationSec != null ? "·" + Math.round(r.durationSec) + "초" : ""}`, ok: true, credits: r.credits, sec: r.seconds, caller: ctx.caller });
    return audioResult(r, { title: `음원 생성 완료 — ElevenLabs Music (${r.model})`, kind: "music-elevenlabs", extra: [r.credits != null ? `차감 크레딧: ${r.credits}` : null, unusedNote(name, args, ["model"], "ElevenLabs로 만들었습니다(모델은 elevenlabs_model)"), ...argNotes] });
  }

  if (name === "media_generate_speech") {
    const isDlg = Array.isArray(args.dialogue) ? args.dialogue.length > 0 : !!(typeof args.dialogue === "string" && args.dialogue.trim());
    const kind = isDlg ? "dialogue" : "speech";
    let r;
    try { r = isDlg ? await E.dialogue(args) : await E.speech(args); }
    catch (e) { await logEleven({ kind, model: args.model || E.DEFAULT_TTS_MODEL, size: String(args.format || "mp3"), ok: false, caller: ctx.caller, err: e.message }); throw e; }
    await logEleven({ kind, model: r.model, size: `${r.chars}자·${r.ext}${r.durationSec != null ? "·" + Math.round(r.durationSec) + "초" : ""}`, ok: true, credits: r.credits, sec: Math.round(r.seconds * 10) / 10, caller: ctx.caller });
    return audioResult(r, {
      title: `${isDlg ? "대화 음성" : "음성"} 생성 완료 — ElevenLabs ${r.modelLabel} (${r.model})`,
      kind: isDlg ? "dialogue" : "speech",
      extra: [
        `목소리: ${r.voices.map((v) => `${v.name}(${v.id}${v.source === "기본" ? ", 기본" : ""})`).join(", ")}`,
        isDlg ? `대사 ${r.lines}줄 · ${r.chars}자` : `글자 ${r.chars}자`,
        r.credits != null ? `차감 크레딧: ${r.credits}` : null,
        ...argNotes,
      ],
    });
  }

  if (name === "media_generate_sound_effect") {
    let r;
    try { r = await E.soundEffect(args); }
    catch (e) { await logEleven({ kind: "sfx", model: args.model || E.DEFAULT_SFX_MODEL, size: String(args.format || "mp3"), ok: false, caller: ctx.caller, err: e.message }); throw e; }
    await logEleven({ kind: "sfx", model: r.model, size: `${r.ext}${r.durationSec != null ? "·" + (Math.round(r.durationSec * 10) / 10) + "초" : ""}${r.loop ? "·반복" : ""}`, ok: true, credits: r.credits, sec: Math.round(r.seconds * 10) / 10, caller: ctx.caller });
    return audioResult(r, {
      title: `효과음 생성 완료 — ElevenLabs (${r.model})`,
      kind: "sfx",
      extra: [r.requestedSec == null ? "길이: 모델이 정함(길이를 지정하면 크레딧이 줄어듦)" : `요청 길이 ${r.requestedSec}초`, r.loop ? "반복 재생용(loop)" : null, r.credits != null ? `차감 크레딧: ${r.credits}` : null, ...argNotes],
    });
  }

  if (name === "media_transcribe") {
    let r;
    try { r = await E.transcribe(args); }
    catch (e) { await logEleven({ kind: "stt", model: args.model || E.DEFAULT_STT_MODEL, size: "", ok: false, caller: ctx.caller, err: e.message }); throw e; }
    await logEleven({ kind: "stt", model: r.model, size: r.durationSec != null ? `${Math.round(r.durationSec)}초` : "", ok: true, credits: r.credits, sec: Math.round(r.seconds * 10) / 10, caller: ctx.caller });
    const body = r.lines.length ? r.lines.join("\n") : r.text;
    const fileText = [`받아쓰기 — ElevenLabs ${r.model}`, `원본: ${String(args.source_url).slice(0, 300)}`, `언어: ${r.language || "확인 안 됨"} · 길이: ${r.durationSec != null ? Math.round(r.durationSec) + "초" : "확인 안 됨"} · 화자 ${r.speakers.length || "구분 안 함"}`, "", body].join("\n");
    const saved = await saveOrNote(Buffer.from(fileText, "utf8"), { kind: "transcript", ext: "txt", contentType: "text/plain; charset=utf-8" });
    const LIMIT = 40000;
    const lines = [
      `받아쓰기 완료 — ElevenLabs ${r.model}`,
      `언어: ${r.language || "확인 안 됨"}${r.languageProb != null ? `(확신도 ${Math.round(r.languageProb * 100)}%)` : ""} · 음성 길이: ${r.durationSec != null ? `${Math.floor(r.durationSec / 60)}분 ${Math.round(r.durationSec % 60)}초` : "확인 안 됨"} · 화자 수: ${r.speakers.length || "구분 안 함"} · 처리 ${Math.round(r.seconds * 10) / 10}초`,
      r.credits != null ? `차감 크레딧: ${r.credits}` : null,
      saved.saved ? `전문(.txt): ${saved.url} (보존기한 ${saved.expiresKst}까지)` : `전문 파일 저장 안 됨: ${saved.reason}`,
      ...r.notes, ...argNotes,
      "",
      body.length > LIMIT ? body.slice(0, LIMIT) + `\n\n… (응답에는 앞 ${LIMIT.toLocaleString()}자만 실었습니다. 전체 ${body.length.toLocaleString()}자는 ${saved.saved ? "위 .txt 주소에 있습니다" : "파일 저장에 실패해 받을 수 없습니다 — 녹음을 나눠 다시 받아쓰세요"}.)` : body,
    ].filter((x) => x != null);
    return { content: [{ type: "text", text: lines.join("\n") }], isError: false };
  }

  if (name === "media_list_voices") {
    const out = await E.listVoices(args);
    const rows = out.rows;
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const md = [`ElevenLabs 목소리 — ${out.scope === "library" ? "공유 라이브러리(무료 플랜은 API로 못 씀)" : "바로 쓸 수 있는 목소리"} ${rows.length}개${out.total != null ? ` (조건에 맞는 전체 ${out.total}개)` : out.hasMore ? " (더 있음 — 검색어·조건을 좁히세요)" : ""}`];
    if (cols.length) {
      md.push("| " + cols.join(" | ") + " |", "|" + cols.map(() => "---").join("|") + "|");
      rows.forEach((r) => md.push("| " + cols.map((c) => (r[c] == null ? "" : String(r[c]).replace(/\|/g, "/"))).join(" | ") + " |"));
    } else md.push("조건에 맞는 목소리가 없습니다.");
    return { content: [{ type: "text", text: md.join("\n") }], structuredContent: out, isError: false };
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
      `음원 생성 완료 — Google ${r.label} (${r.model})${saved.saved ? "" : " — 그러나 파일을 저장하지 못해 전달하지 못했습니다"}`,
      `길이: ${mm} · ${r.ext.toUpperCase()} · ${Math.round(r.buffer.length / 1024)}KB · 생성 ${r.seconds}초`,
      ...r.notes, unusedNote(name, args, ["elevenlabs_model"], "Lyria로 만들었습니다"), ...argNotes,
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
        elevenlabs: { apiKeyConfigured: E.available(), defaultTtsModel: E.DEFAULT_TTS_MODEL, defaultVoice: E.DEFAULT_VOICE.name, defaultSfxModel: E.DEFAULT_SFX_MODEL, defaultSttModel: E.DEFAULT_STT_MODEL },
      },
      usageLog: { configured: U.configured(), maxRows: U.MAX_ROWS },
      blobConfigured: S.blobConfigured(),
      retentionDays: S.retentionDays(),
    };
    if (E.available()) { try { status.engines.elevenlabs.subscription = await E.subscription(); } catch (e) { status.engines.elevenlabs.subscriptionError = e.message; } }
    try { status.geminiModels = await G.listMediaModels(); } catch (e) { status.geminiModelListError = e.message; }
    try { status.storage = await S.cleanupExpired({ dryRun: true }); } catch (e) { status.storageError = e.message; }
    return { content: [{ type: "text", text: JSON.stringify(status, null, 2) }], isError: false };
  }

  if (name === "media_usage") {
    const by = ["summary", "daily", "models", "recent", "openai_actual", "gemini_actual", "elevenlabs_actual", "cloud_actual"].includes(args.group_by) ? args.group_by : "summary";
    let out;
    if (by === "elevenlabs_actual") {
      const sub = await E.subscription();
      // 이번 주기(마지막 초기화 이후) 이 서버가 쓴 크레딧 — 주기 시작은 다음 초기화에서 한 주기를 거슬러 센다(월 단위)
      let since = null;
      if (sub.resetIso) { const d = new Date(sub.resetIso); d.setUTCMonth(d.getUTCMonth() - 1); since = d.toISOString(); }
      const mine = await U.sumCredits(["elevenlabs"], since).catch(() => null);
      const pct = sub.limit ? Math.round(sub.used / sub.limit * 1000) / 10 : null;
      out = { meta: { 기준: "ElevenLabs GET /v1/user/subscription(실시간, 크레딧을 쓰지 않는 조회) — 계정 전체(웹 화면 사용 포함)", 등급: sub.tier, 상태: sub.status },
        rows: [{ 항목: "(이번 주기 크레딧)", 등급: sub.tier, "사용 크레딧": sub.used, "한도 크레딧": sub.limit, "남은 크레딧": sub.remaining, "사용률(%)": pct, "다음 초기화(KST)": sub.resetKst, "이 서버 사용(주기 시작 이후)": mine, 초과사용: sub.overage, 목소리슬롯: sub.voiceSlots, 비고: sub.tier === "free" ? "무료 플랜 — 비상업 용도·공개 시 ElevenLabs 표기, 음악·라이브러리 목소리 API 불가" : "" }] };
    } else if (by === "openai_actual") {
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
      let gl = null;
      try { gl = JSON.parse(process.env.GEMINI_CREDIT_LEDGER || "null"); } catch (e) { gl = null; }
      const hasLedger = !!(gl && Array.isArray(gl.entries) && gl.entries.length);
      const first = hasLedger ? gl.entries.map((x) => x.date).sort()[0] : null;
      let cached = await U.cacheGet("gemini_costs"), res, fetchedAt, stale = null;
      const usable = !!cached && cached.month === month && cached.since === first;
      if (usable && Date.now() - cached.at < 3600000) { res = cached.res; fetchedAt = cached.at; }
      else {
        try { res = await GB.fetchGeminiCosts(first); fetchedAt = Date.now(); await U.cacheSet("gemini_costs", { month, since: first, at: fetchedAt, res }); }
        catch (e) { if (!usable) throw e; res = cached.res; fetchedAt = cached.at; stale = e.message; }
      }
      // 'prior' = 첫 충전일부터 지난달 1일 전까지의 합 — 잔액에만 쓰고 날짜별 표에는 싣지 않는다(1.5.0 전에는 빠져 두 달 뒤부터 잔액이 많게 나왔다)
      const priorRows = res.rows.filter((x) => x.date === "prior");
      res = Object.assign({}, res, { rows: res.rows.filter((x) => x.date !== "prior") });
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
      if (hasLedger) {
        const fx = Number(gl.fx) || 0;
        const adds = gl.entries.reduce((a, x) => a + Number(x.add || 0), 0);
        let bal, basis;
        if (!res.notReady) {
          const spent = priorRows.concat(res.rows.filter((x) => x.date >= first)).reduce((a, x) => a + net(x), 0);
          bal = adds - spent; basis = `충전 합 ${Math.round(adds)} − ${first} 이후 실제 청구 ${Math.round(spent)}(결제 내역)`;
        } else if (gl.snapshot && fx) {
          const est = await U.sumEstimate(["gemini", "lyria"], gl.snapshot.at);
          const later = gl.entries.filter((x) => x.date > new Date(Date.parse(gl.snapshot.at) + 9 * 3600000).toISOString().slice(0, 10)).reduce((a, x) => a + Number(x.add || 0), 0);
          bal = Number(gl.snapshot.balance) + later - est * fx;
          basis = `화면 잔액 ${gl.snapshot.balance}(${new Date(Date.parse(gl.snapshot.at) + 9 * 3600000).toISOString().slice(0, 16).replace("T", " ")}) − 그 뒤 서버 추정 $${r2(est)} × ${fx}원(결제 내역 들어오기 전 임시 계산)`;
        }
        if (bal != null) {
          const estMonthUsd = await U.sumEstimate(["gemini", "lyria"], new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), 1) - 9 * 3600000).toISOString());
          // 결제 내역이 있으면 그 실제 금액으로, 없으면 서버 추정으로 하루 평균을 낸다
          const perDay = (res.notReady ? estMonthUsd * fx : Math.max(total, estMonthUsd * fx)) / k.getUTCDate();
          const runout = perDay > 0 ? new Date(Date.now() + 9 * 3600000 + bal / perDay * 86400000).toISOString().slice(0, 10) : null;
          out.meta["남은 충전 잔액"] = Math.round(bal);
          out.meta["잔액 기준"] = basis;
          out.rows.unshift({ 날짜: "", 항목: "(남은 충전 잔액)", 금액: Math.round(bal), 충전액: Math.round(adds), "누적 사용": Math.round(adds - bal), 통화: gl.currency || "KRW", 월: month, 상태: "정상", 환율: fx || null, 비고: (runout ? `이번 달 하루 평균 약 ${Math.round(perDay)}원으로 쓰면 ${runout}쯤 소진` : "이번 달 사용 없음") + ` · ${basis}` });
        }
      }
    } else if (by === "cloud_actual") {
      const k = new Date(Date.now() + 9 * 3600000), month = k.toISOString().slice(0, 7);
      const prev = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
      let cached = await U.cacheGet("cloud_costs"), res, fetchedAt, stale = null;
      if (cached && cached.month === month && Date.now() - cached.at < 3600000) { res = cached.res; fetchedAt = cached.at; }
      else {
        try { res = await GB.fetchCloudCosts(); fetchedAt = Date.now(); await U.cacheSet("cloud_costs", { month, at: fetchedAt, res }); }
        catch (e) { if (!cached || cached.month !== month) throw e; res = cached.res; fetchedAt = cached.at; stale = e.message; }
      }
      const r2 = (v) => Math.round(v * 100) / 100;
      const currency = (res.rows[0] && res.rows[0].currency) || "";
      const sum = (m, f) => res.rows.filter((x) => x.month === m).reduce((a, x) => a + f(x), 0);
      // Cloud Run 무료 등급(요청 기반 결제, 월) — 가격 단위가 second(CPU)·gibibyte second(메모리)·count/requests(요청)인 SKU를 합친다
      const run = res.rows.filter((x) => x.month === month && x.service === "Cloud Run");
      const pick = (re, unitRe) => run.filter((x) => re.test(x.sku) && (!unitRe || unitRe.test(x.unit))).reduce((a, x) => a + x.qty, 0);
      const cpu = pick(/cpu/i, /second/i), mem = pick(/memory/i, /second/i), req = pick(/request/i);
      const free = { cpu: 180000, mem: 360000, req: 2000000 };
      const pct = (v, lim) => Math.round(v / lim * 1000) / 10;
      out = { meta: { 기준: "Google Cloud 결제 내역 BigQuery 내보내기 — Cloud Run·Cloud Build·Artifact Registry(한국시간 월, 하루쯤 늦게 반영). 금액은 크레딧 차감 전, 무료 등급은 크레딧(FREE_TIER)으로 빠짐", 상태: res.notReady ? "내보내기 데이터가 아직 없음" : "정상", 통화: currency, 조회시각: new Date(fetchedAt + 9 * 3600000).toISOString().slice(0, 16).replace("T", " "), 갱신실패: stale, 이번달: month,
          "이번 달 사용액": r2(sum(month, (x) => x.cost)), "이번 달 크레딧": r2(sum(month, (x) => x.credits)), "이번 달 청구 예상(크레딧 차감 후)": r2(sum(month, (x) => x.cost + x.credits)),
          "지난달 청구(크레딧 차감 후)": r2(sum(prev, (x) => x.cost + x.credits)),
          "Cloud Run CPU(vCPU초)": Math.round(cpu), "CPU 무료 대비(%)": pct(cpu, free.cpu), "Cloud Run 메모리(GiB초)": Math.round(mem), "메모리 무료 대비(%)": pct(mem, free.mem), "Cloud Run 요청(건)": Math.round(req), "요청 무료 대비(%)": pct(req, free.req) },
        rows: [{ 월: month, 서비스: "(이번 달 합계)", 항목: "", 사용량: null, 단위: "", 사용액: r2(sum(month, (x) => x.cost)), 크레딧: r2(sum(month, (x) => x.credits)), "청구(차감 후)": r2(sum(month, (x) => x.cost + x.credits)), 통화: currency,
          "지난달 청구(차감 후)": r2(sum(prev, (x) => x.cost + x.credits)), "CPU(vCPU초)": Math.round(cpu), "CPU 무료(vCPU초)": free.cpu, "메모리(GiB초)": Math.round(mem), "메모리 무료(GiB초)": free.mem, "요청(건)": Math.round(req), "요청 무료(건)": free.req, 상태: res.notReady ? "데이터 대기" : "정상" }]
          .concat(res.rows.map((x) => ({ 월: x.month, 서비스: x.service, 항목: x.sku, 사용량: Math.round(x.qty * 1000) / 1000, 단위: x.unit, 사용액: r2(x.cost), 크레딧: r2(x.credits), "청구(차감 후)": r2(x.cost + x.credits), 통화: x.currency }))) };
    } else out = await U.report(by, { limit: args.limit });
    const rows = out.rows || [];
    const cols = rows.length ? Object.keys(rows[0]) : [];
    const md = [`미디어 생성 사용량 — ${by} (${rows.length}행, ${by === "openai_actual" ? "OpenAI 실제 청구액" : by === "gemini_actual" ? "Gemini 실제 청구액" : by === "elevenlabs_actual" ? "ElevenLabs 구독 크레딧" : by === "cloud_actual" ? "구글 클라우드 변환 서버 실제 사용량·청구액" : "비용은 추정"})`];
    if (cols.length) {
      md.push("| " + cols.join(" | ") + " |", "|" + cols.map(() => "---").join("|") + "|");
      rows.slice(0, USAGE_TABLE_MAX).forEach((r) => md.push("| " + cols.map((c) => (r[c] == null ? "" : String(r[c]).replace(/\|/g, "/"))).join(" | ") + " |"));
      if (rows.length > USAGE_TABLE_MAX) md.push("", `※ 표에는 ${rows.length}행 중 앞 ${USAGE_TABLE_MAX}행만 실었습니다. 전체는 구조화 결과(structuredContent.rows)에 있습니다.`);
      const kept = out.meta && out.meta["보관_건수"];
      if (by === "recent" && kept > rows.length) md.push("", `※ 기록 ${kept}건 중 최근 ${rows.length}건입니다. 더 보려면 limit을 키우세요(최대 200).`);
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
      return { jsonrpc: "2.0", id, result: { tools: ctx && ctx.only ? TOOLS.filter((t) => ctx.only.includes(t.name)) : TOOLS } };
    case "tools/call": {
      const name = params && params.name;
      if (!TOOLS.some((t) => t.name === name)) return { jsonrpc: "2.0", id, error: { code: -32602, message: `알 수 없는 도구입니다: ${name}` } };
      if (ctx && ctx.only && !ctx.only.includes(name)) return { jsonrpc: "2.0", id, error: { code: -32001, message: `이 키로는 쓸 수 없는 도구입니다: ${name}` } };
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
  let only = null;
  {
    let gk = (req.query && req.query.k) || null;
    if (!gk) { try { gk = new URL(req.url, "http://localhost").searchParams.get("k"); } catch (e) { gk = null; } }
    const full = GATE_KEYS.length === 0 || (!!gk && GATE_KEYS.includes(gk));
    if (!full && gk && TOOL_KEYS[gk]) only = TOOL_KEYS[gk];
    const allowed = full || !!only;
    caller = keyLabel(gk);
    console.log(`[gate] mode=${GATE_MODE} caller=${caller} allowed=${allowed}${only ? " only=" + only.join("+") : ""}`);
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
    if (Array.isArray(body)) res.status(200).json(await Promise.all(body.map((b) => handleRpc(b, { caller, only }))));
    else res.status(200).json(await handleRpc(body, { caller, only }));
  } catch (err) {
    res.status(500).json({ jsonrpc: "2.0", id: (body && body.id) || null, error: { code: -32000, message: err.message } });
  }
};

module.exports._internal = { callTool, handleRpc, TOOLS, chooseEngine, normalizeArgs };

// OpenAI GPT Image 생성 — OPENAI_API_KEY로 Images API를 직접 부른다(참조 이미지가 있으면 /images/edits).
// (옛 openai-image-mcp 경유 경로는 그 서버를 2026-12-01 삭제하면서 걷어 냈다.)

const OPENAI_IMAGES_URL = "https://api.openai.com/v1/images/generations";
const OPENAI_EDITS_URL = "https://api.openai.com/v1/images/edits";
const GPT_MODELS = ["gpt-image-2", "gpt-image-1.5", "gpt-image-1", "gpt-image-1-mini"];
const GPT_SIZES = ["auto", "1024x1024", "1536x1024", "1024x1536", "2048x2048"];
const GPT_QUALITY = ["auto", "low", "medium", "high"];

// 화면비·해상도 → GPT 크기. GPT가 그대로 낼 수 있는 비율이면 exact=true.
function gptSizeFor(aspectRatio, imageSize) {
  const big = imageSize === "2K" || imageSize === "4K";
  if (aspectRatio === "1:1") return { size: big ? "2048x2048" : "1024x1024", exact: imageSize !== "4K" };
  if (aspectRatio === "3:2") return { size: "1536x1024", exact: !big };
  if (aspectRatio === "2:3") return { size: "1024x1536", exact: !big };
  const [w, h] = String(aspectRatio || "1:1").split(":").map(Number);
  if (w > h) return { size: "1536x1024", exact: false };
  if (w < h) return { size: "1024x1536", exact: false };
  return { size: "1024x1024", exact: false };
}

function directAvailable() {
  return !!(process.env.OPENAI_API_KEY || "").trim();
}
function openaiAvailable() {
  return directAvailable();
}

// 토큰 단가(USD/100만 토큰) — 2026-12 OpenAI 가격표 기준. 확인한 모델만 넣는다(없으면 비용 '단가 미확인').
const GPT_PRICES = {
  "gpt-image-2": { textIn: 5, imageIn: 8, imageOut: 30 },
};
function gptCostUsd(model, usage) {
  const p = GPT_PRICES[model];
  if (!p || !usage) return null;
  const d = usage.input_tokens_details || {};
  const textIn = d.text_tokens != null ? d.text_tokens : (d.image_tokens != null ? Math.max(0, (usage.input_tokens || 0) - d.image_tokens) : (usage.input_tokens || 0));
  const imageIn = d.image_tokens || 0;
  const out = usage.output_tokens || 0;
  return (textIn * p.textIn + imageIn * p.imageIn + out * p.imageOut) / 1e6;
}

async function generateOpenAIImage({ prompt, model, size, quality, output_format, refs }) {
  model = GPT_MODELS.includes(model) ? model : "gpt-image-2";
  size = GPT_SIZES.includes(size) ? size : "1024x1024";
  quality = GPT_QUALITY.includes(quality) ? quality : "medium";
  output_format = ["png", "jpeg", "webp"].includes(output_format) ? output_format : "png";
  const mimeType = output_format === "jpeg" ? "image/jpeg" : output_format === "webp" ? "image/webp" : "image/png";
  const t0 = Date.now();

  refs = Array.isArray(refs) ? refs : [];
  if (!directAvailable()) throw new Error("OPENAI_API_KEY 환경변수가 설정되어 있지 않습니다.");
  {
    let res;
    if (refs.length) {
      // 편집: multipart — image[]에 참조 이미지(최대 16장)
      const form = new FormData();
      form.append("model", model);
      form.append("prompt", prompt);
      form.append("size", size);
      form.append("quality", quality);
      form.append("output_format", output_format);
      refs.forEach((r, i) => {
        const ext = r.mime === "image/png" ? "png" : r.mime === "image/webp" ? "webp" : "jpg";
        form.append("image[]", new Blob([r.buffer], { type: r.mime }), `ref${i + 1}.${ext}`);
      });
      res = await fetch(OPENAI_EDITS_URL, { method: "POST", headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY.trim()}` }, body: form });
    } else {
      res = await fetch(OPENAI_IMAGES_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY.trim()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model, prompt, size, quality, output_format, n: 1 }),
      });
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`OpenAI API 오류 HTTP ${res.status}: ${(json && json.error && json.error.message) || ""}`);
    const item = json && json.data && json.data[0];
    if (!item || !item.b64_json) throw new Error("OpenAI 응답에 이미지 데이터가 없습니다.");
    const usage = json.usage || null;
    return { buffer: Buffer.from(item.b64_json, "base64"), mimeType, model, size, quality, route: refs.length ? `직접 호출(편집, 참조 ${refs.length}장)` : "직접 호출", seconds: (Date.now() - t0) / 1000, usage, costUsd: gptCostUsd(model, usage) };
  }
}

module.exports = { generateOpenAIImage, gptSizeFor, openaiAvailable, directAvailable, gptCostUsd, GPT_MODELS, GPT_QUALITY, GPT_PRICES };

// ── 실제 청구액(조직 Costs API) — 관리자 키 OPENAI_ADMIN_KEY 필요. 조직 전체 금액(이미지 외 사용 포함)이다.
// 문서: GET /v1/organization/costs (start_time 유닉스초, bucket_width=1d, group_by=line_item, limit ≤180). 하루 버킷은 UTC 기준.
function adminAvailable() { return !!(process.env.OPENAI_ADMIN_KEY || "").trim(); }
async function fetchOrgCosts(startSec) {
  if (!adminAvailable()) throw new Error("OPENAI_ADMIN_KEY가 설정되어 있지 않습니다.");
  const out = [];
  let page = null;
  for (let i = 0; i < 5; i++) {
    const u = new URL("https://api.openai.com/v1/organization/costs");
    u.searchParams.set("start_time", String(startSec));
    u.searchParams.set("bucket_width", "1d");
    u.searchParams.set("limit", "180");
    u.searchParams.append("group_by", "line_item");
    if (page) u.searchParams.set("page", page);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    let res, json;
    try {
      // Vercel 공용 출구 IP에서 429(분당 30회)가 자주 난다(2026-12-01 실측 — 같은 키로 다른 곳에서는 200). 짧게 기다려 다시 시도.
      for (let a = 0; a < 4; a++) {
        res = await fetch(u, { headers: { Authorization: `Bearer ${process.env.OPENAI_ADMIN_KEY.trim()}`, "User-Agent": "media-gen-mcp/1.2" }, signal: ctrl.signal });
        json = await res.json().catch(() => null);
        if (res.status !== 429) break;
        await new Promise((r) => setTimeout(r, 1500 * (a + 1)));
      }
    } finally { clearTimeout(timer); }
    if (!res.ok) throw new Error(`OpenAI Costs API 오류 HTTP ${res.status}: ${(json && json.error && json.error.message) || ""}`);
    (json.data || []).forEach((b) => {
      const d = new Date(b.start_time * 1000).toISOString().slice(0, 10);
      (b.results || []).forEach((r) => {
        const v = Number(r.amount && r.amount.value) || 0;
        if (v) out.push({ date: d, line_item: r.line_item || "(미구분)", usd: v, currency: (r.amount && r.amount.currency) || "usd" });
      });
    });
    if (!json.has_more || !json.next_page) break;
    page = json.next_page;
  }
  return out;
}
module.exports.adminAvailable = adminAvailable;
module.exports.fetchOrgCosts = fetchOrgCosts;

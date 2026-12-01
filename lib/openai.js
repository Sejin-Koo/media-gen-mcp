// OpenAI GPT Image 생성
// 두 가지 경로:
//  1) OPENAI_API_KEY가 있으면 OpenAI Images API를 직접 부른다(참조 이미지가 있으면 /images/edits).
//  2) 없으면 기존 openai-image-mcp 서버(OPENAI_IMAGE_MCP_URL, ?k= 포함)의 generate_image를 대신 부른다.
//     기존 서버의 OPENAI_API_KEY는 Sensitive라 값을 옮길 수 없어 이렇게 두었다(2026-12-01).
//     키를 이 서버에 직접 넣으면 기존 서버 없이 동작한다.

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
function proxyAvailable() {
  return !!(process.env.OPENAI_IMAGE_MCP_URL || "").trim();
}
function openaiAvailable() {
  return directAvailable() || proxyAvailable();
}

async function generateOpenAIImage({ prompt, model, size, quality, output_format, refs }) {
  model = GPT_MODELS.includes(model) ? model : "gpt-image-2";
  size = GPT_SIZES.includes(size) ? size : "1024x1024";
  quality = GPT_QUALITY.includes(quality) ? quality : "medium";
  output_format = ["png", "jpeg", "webp"].includes(output_format) ? output_format : "png";
  const mimeType = output_format === "jpeg" ? "image/jpeg" : output_format === "webp" ? "image/webp" : "image/png";
  const t0 = Date.now();

  refs = Array.isArray(refs) ? refs : [];
  if (refs.length && !directAvailable()) throw new Error("GPT 참조 이미지 편집은 OPENAI_API_KEY가 있어야 합니다.");
  if (directAvailable()) {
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
    return { buffer: Buffer.from(item.b64_json, "base64"), mimeType, model, size, quality, route: refs.length ? `직접 호출(편집, 참조 ${refs.length}장)` : "직접 호출", seconds: (Date.now() - t0) / 1000 };
  }

  if (!proxyAvailable()) throw new Error("OpenAI 경로가 설정되지 않았습니다(OPENAI_API_KEY 또는 OPENAI_IMAGE_MCP_URL 필요).");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 120000);
  let res;
  try {
    res = await fetch(process.env.OPENAI_IMAGE_MCP_URL.trim(), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "generate_image", arguments: { prompt, model, size, quality, output_format } } }),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "openai-image-mcp 응답이 120초 안에 오지 않았습니다." : `openai-image-mcp 연결 실패: ${e.message}`);
  } finally {
    clearTimeout(timer);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new Error(`openai-image-mcp 오류 HTTP ${res.status}`);
  if (json.error) throw new Error(`openai-image-mcp 오류: ${json.error.message}`);
  const content = (json.result && json.result.content) || [];
  const img = content.find((c) => c.type === "image");
  if (!img) {
    const t = content.filter((c) => c.type === "text").map((c) => c.text).join(" ");
    throw new Error(t || "openai-image-mcp가 이미지를 돌려주지 않았습니다.");
  }
  return { buffer: Buffer.from(img.data, "base64"), mimeType: img.mimeType || mimeType, model, size, quality, route: "openai-image-mcp 경유", seconds: (Date.now() - t0) / 1000 };
}

module.exports = { generateOpenAIImage, gptSizeFor, openaiAvailable, directAvailable, GPT_MODELS, GPT_QUALITY };

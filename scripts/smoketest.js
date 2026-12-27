// 로컬 스모크테스트: node scripts/smoketest.js [image]
// GEMINI_API_KEY는 환경변수로 넣는다(저장소에 두지 않음). image 인자를 주면 실제 생성 1회(과금 약 $0.034).
const handler = require("../api/mcp");
const G = require("../lib/gemini");

function mockRes() {
  const r = { code: 200, headers: {}, body: null };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  r.status = (c) => { r.code = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.end = () => r;
  return r;
}
async function rpc(body, { url = "/api/mcp", headers = {} } = {}) {
  const res = mockRes();
  await handler({ method: "POST", url, headers, body, query: {} }, res);
  return res;
}

(async () => {
  const ok = (c, m) => console.log(`${c ? "PASS" : "FAIL"} ${m}`);
  let r = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2099-01-01" } });
  ok(r.body.result.protocolVersion === "2025-11-25", `initialize 미지원 버전 → ${r.body.result.protocolVersion}`);
  r = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { headers: { "mcp-protocol-version": "2099-01-01" } });
  ok(r.code === 400, `미지원 헤더 400 → ${r.code}`);
  r = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" });
  ok(r.code === 202, `알림 202 → ${r.code}`);
  r = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  ok(r.body.result.tools.length === 8, `tools/list ${r.body.result.tools.map((t) => t.name).join(", ")}`);
  r = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "media_generate_image", arguments: { prompt: "" } } });
  ok(r.body.result.isError && /prompt/.test(r.body.result.content[0].text), `빈 prompt 안내: ${r.body.result.content[0].text}`);
  r = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "media_generate_music", arguments: { prompt: "x", model: "lyria-3-clip-preview", format: "wav" } } });
  ok(r.body.result.isError && /WAV/.test(r.body.result.content[0].text), `클립 WAV 안내: ${r.body.result.content[0].text}`);
  r = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "media_generate_image", arguments: { prompt: "x", engine: "gemini", reference_images: "[\"ftp://x\"]" } } });
  ok(r.body.result.isError && /http/.test(r.body.result.content[0].text), `참조 주소 형식 안내(문자열 배열 인자): ${r.body.result.content[0].text}`);
  r = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "media_status", arguments: {} } });
  console.log(r.body.result.content[0].text);

  const fs = require("fs");
  for (const f of ["/home/claude/test_out/clip_1.mp3", "/home/claude/test_out/song_1.mp3"]) {
    if (fs.existsSync(f)) console.log(`mp3 길이 ${f}: ${G.mp3Duration(fs.readFileSync(f))}초`);
  }
  if (fs.existsSync("/home/claude/test_out/nb21_0.jpg")) console.log("jpeg 크기", G.imageDims(fs.readFileSync("/home/claude/test_out/nb21_0.jpg")));

  if (process.argv[2] === "image") {
    r = await rpc({ jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "media_generate_image", arguments: { prompt: "A simple flat icon of a blue paper airplane, white background, no text.", engine: "gemini", gemini_model: "gemini-3.1-flash-lite-image", aspect_ratio: "4:3", image_size: "1K" } } });
    console.log(r.body.result.content.map((c) => (c.type === "text" ? c.text : `[${c.type} ${c.mimeType} ${c.data.length} b64]`)).join("\n"));
  }
})().catch((e) => { console.error(e); process.exit(1); });

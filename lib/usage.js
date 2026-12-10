// 사용 기록 — 호출마다 한 줄(JSON)을 Upstash Redis 목록에 쌓고, media_usage 도구가 모아 보여 준다.
// 저장소: agent-relay-usage(중계 서버와 같은 Redis)를 접두어 KV로 연결. 키는 "media:" 아래만 쓴다.
// 용량: 목록은 최근 MAX_ROWS건만 남긴다(한 줄 약 300바이트 → 최대 약 1.5MB). 그보다 오래된 기록은 자동으로 밀려난다.
// 비용은 추정이다 — GPT는 응답의 토큰 사용량 × 공개 단가, Gemini는 1장·1곡 정가표. 실제 청구액은 각 회사 콘솔이 기준.

const LOG_KEY = "media:log";
const MAX_ROWS = 5000;

function conn() {
  const url = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ""), token } : null;
}
function configured() { return !!conn(); }

async function pipeline(cmds, timeoutMs) {
  const c = conn();
  if (!c) throw new Error("사용 기록 저장소(KV_REST_API_URL·KV_REST_API_TOKEN)가 설정되지 않았습니다");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 4000);
  try {
    const r = await fetch(`${c.url}/pipeline`, { method: "POST", headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/json" }, body: JSON.stringify(cmds), signal: ctrl.signal });
    const j = await r.json().catch(() => null);
    if (!r.ok || !Array.isArray(j)) throw new Error(`Redis HTTP ${r.status}`);
    return j.map((x) => x.result);
  } finally { clearTimeout(timer); }
}

function kstNow(ms) { return new Date((ms == null ? Date.now() : ms) + 9 * 3600000); }
function kstDate(ms) { return kstNow(ms).toISOString().slice(0, 10); }

// 기록 실패는 생성 결과에 영향을 주지 않는다(로그만 남김).
async function logCall(rec) {
  try {
    const row = Object.assign({ t: new Date().toISOString(), d: kstDate() }, rec);
    if (row.err) row.err = String(row.err).slice(0, 200);
    await pipeline([["LPUSH", LOG_KEY, JSON.stringify(row)], ["LTRIM", LOG_KEY, 0, MAX_ROWS - 1]], 3000);
  } catch (e) { console.log(`[usage] log failed: ${e.message}`); }
}

async function readAll() {
  const [list] = await pipeline([["LRANGE", LOG_KEY, 0, MAX_ROWS - 1]], 8000);
  return (list || []).map((s) => { try { return JSON.parse(s); } catch (e) { return null; } }).filter(Boolean);
}

const SVC = { gpt: "OpenAI", gemini: "Google Gemini", lyria: "Google Gemini", elevenlabs: "ElevenLabs" };
const KIND = { music: "음원", image: "이미지", speech: "음성", dialogue: "대화 음성", sfx: "효과음", stt: "받아쓰기" };
const kindLabel = (k) => KIND[k] || k || "이미지";
const r4 = (v) => Math.round(v * 10000) / 10000;

// group_by: summary(이번 달 회사별) | daily(지난달 1일부터 날짜×회사) | models(이번 달 회사×모델) | recent(최근 호출)
async function report(by, opts) {
  opts = opts || {};
  const rows = await readAll();
  const today = kstDate(), month = today.slice(0, 7);
  const k = kstNow(), y = k.getUTCFullYear(), m = k.getUTCMonth();
  const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate(), dayOfMonth = k.getUTCDate();
  const prevFirst = new Date(Date.UTC(y, m - 1, 1)).toISOString().slice(0, 10);
  const svc = (r) => SVC[r.engine] || r.engine || "기타";
  const meta = { 기록_시작: rows.length ? rows[rows.length - 1].d : null, 보관_건수: rows.length, 보관_상한: MAX_ROWS, 오늘: today, 비용_기준: "추정 — GPT는 응답 토큰×공개 단가, Gemini는 1장·1곡 정가표, ElevenLabs는 구독 크레딧(추가 비용 0, 크레딧 열에 차감량). 실패 호출은 0" };

  if (by === "recent") {
    const n = Math.min(200, Math.max(1, Number(opts.limit) || 30));
    return { meta, rows: rows.slice(0, n).map((r) => ({ 시각: new Date(Date.parse(r.t) + 9 * 3600000).toISOString().slice(0, 19).replace("T", " "), 회사: svc(r), 종류: kindLabel(r.kind), 모델: r.model || "", 크기: r.size || "", 성공: r.ok ? "성공" : "실패", "추정 비용(USD)": r.cost == null ? null : r4(r.cost), 비용근거: r.basis || "", 크레딧: r.cr == null ? null : r.cr, "입력 토큰": r.tin == null ? null : r.tin, "출력 토큰": r.tout == null ? null : r.tout, "소요(초)": r.sec == null ? null : r.sec, 호출키: r.caller || "", 오류: r.err || "" })) };
  }

  if (by === "daily") {
    const m2 = {};
    rows.filter((r) => r.d >= prevFirst).forEach((r) => {
      const key = r.d + "|" + svc(r);
      const o = m2[key] || (m2[key] = { 날짜: r.d, 회사: svc(r), 호출: 0, 실패: 0, "추정 비용(USD)": 0 });
      o.호출++; if (!r.ok) o.실패++; o["추정 비용(USD)"] += r.cost || 0; o.크레딧 = (o.크레딧 || 0) + (r.cr || 0);
    });
    return { meta, rows: Object.values(m2).map((o) => Object.assign(o, { "추정 비용(USD)": r4(o["추정 비용(USD)"]) })).sort((a, b) => a.날짜 < b.날짜 ? -1 : a.날짜 > b.날짜 ? 1 : a.회사 < b.회사 ? -1 : 1) };
  }

  const cur = rows.filter((r) => r.d.slice(0, 7) === month);
  if (by === "models") {
    const m2 = {};
    cur.forEach((r) => {
      const key = [svc(r), r.kind, r.model].join("|");
      const o = m2[key] || (m2[key] = { 회사: svc(r), 종류: kindLabel(r.kind), 모델: r.model || "", 호출: 0, 성공: 0, 실패: 0, "추정 비용(USD)": 0, 크레딧: 0, _unk: 0 });
      o.크레딧 += r.cr || 0;
      o.호출++; if (r.ok) o.성공++; else o.실패++;
      if (r.ok && r.cost == null) o._unk++;
      o["추정 비용(USD)"] += r.cost || 0;
    });
    return { meta, rows: Object.values(m2).map((o) => { const out = Object.assign({}, o, { "추정 비용(USD)": r4(o["추정 비용(USD)"]), "건당 평균(USD)": o.성공 - o._unk > 0 ? r4(o["추정 비용(USD)"] / (o.성공 - o._unk)) : null, "단가 미확인": o._unk }); delete out._unk; return out; }).sort((a, b) => b["추정 비용(USD)"] - a["추정 비용(USD)"]) };
  }

  // summary — 이번 달 회사별 + 합계. 월말 추정 = 지금까지 ÷ 지난 날수(오늘 포함) × 그 달 일수
  // ElevenLabs는 키가 있으면 이번 달 호출이 없어도 줄을 둔다(대시보드가 회사=ElevenLabs 줄을 읽음)
  const order = ["OpenAI", "Google Gemini"].concat(cur.some((r) => r.engine === "elevenlabs") || (process.env.ELEVENLABS_API_KEY || "").trim() ? ["ElevenLabs"] : []);
  const m2 = {};
  order.forEach((s) => { m2[s] = { 회사: s, 이미지: 0, 음원: 0, 음성효과음: 0, 크레딧: 0, 호출: 0, 실패: 0, "이번 달 추정 비용(USD)": 0, 단가미확인: 0, 마지막: "" }; });
  cur.forEach((r) => {
    const o = m2[svc(r)] || (m2[svc(r)] = { 회사: svc(r), 이미지: 0, 음원: 0, 음성효과음: 0, 크레딧: 0, 호출: 0, 실패: 0, "이번 달 추정 비용(USD)": 0, 단가미확인: 0, 마지막: "" });
    o.호출++; if (!r.ok) o.실패++; else if (r.kind === "music") o.음원++; else if (r.kind === "image" || !r.kind) o.이미지++; else o.음성효과음++;
    o.크레딧 += r.cr || 0;
    if (r.ok && r.cost == null) o.단가미확인++;
    o["이번 달 추정 비용(USD)"] += r.cost || 0;
    if (r.t > o.마지막) o.마지막 = r.t;
  });
  const list = Object.values(m2);
  const tot = { 회사: "합계", 이미지: 0, 음원: 0, 음성효과음: 0, 크레딧: 0, 호출: 0, 실패: 0, "이번 달 추정 비용(USD)": 0, 단가미확인: 0, 마지막: "" };
  list.forEach((o) => { ["이미지", "음원", "음성효과음", "크레딧", "호출", "실패", "이번 달 추정 비용(USD)", "단가미확인"].forEach((f) => { tot[f] += o[f]; }); if (o.마지막 > tot.마지막) tot.마지막 = o.마지막; });
  const out = list.concat([tot]).map((o) => {
    const c = o["이번 달 추정 비용(USD)"];
    return Object.assign({}, o, { "이번 달 추정 비용(USD)": r4(c), "월말 추정(USD)": r4(c / dayOfMonth * daysInMonth), 마지막: o.마지막 ? new Date(Date.parse(o.마지막) + 9 * 3600000).toISOString().slice(0, 16).replace("T", " ") : "", 월: month, "지난 날수": dayOfMonth, "그 달 일수": daysInMonth });
  });
  return { meta, rows: out };
}

// 작은 값 보관(외부 조회 결과 캐시) — media:cache:<이름>
async function cacheGet(name) {
  try { const [v] = await pipeline([["GET", "media:cache:" + name]], 3000); return v ? JSON.parse(v) : null; } catch (e) { return null; }
}
async function cacheSet(name, obj, ttlSec) {
  try { await pipeline([["SET", "media:cache:" + name, JSON.stringify(obj), "EX", ttlSec || 172800]], 3000); } catch (e) { console.log(`[usage] cache set failed: ${e.message}`); }
}

// 기록된 차감 크레딧 합 — engines에 든 엔진만, sinceIso 이후
async function sumCredits(engines, sinceIso) {
  const rows = await readAll();
  return rows.filter((r) => engines.includes(r.engine) && (!sinceIso || r.t > sinceIso)).reduce((a, r) => a + (r.cr || 0), 0);
}

// 기록된 추정 비용 합(USD) — engines에 든 엔진만, sinceIso 이후(없으면 전체)
async function sumEstimate(engines, sinceIso) {
  const rows = await readAll();
  return rows.filter((r) => engines.includes(r.engine) && (!sinceIso || r.t > sinceIso)).reduce((a, r) => a + (r.cost || 0), 0);
}

module.exports = { logCall, report, configured, cacheGet, cacheSet, sumEstimate, sumCredits, MAX_ROWS };

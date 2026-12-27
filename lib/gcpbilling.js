// Gemini 실제 청구액 — Google Cloud 결제 내역 BigQuery 내보내기(Standard usage cost)를 읽는다.
// 환경변수: GCP_SA_EMAIL(서비스 계정 이메일), GCP_SA_KEY(개인 키 PEM 본문 — 머리·꼬리 줄 없이 한 줄),
//          GCP_BILLING_DATASET(예: gen-lang-client-0592901760.billing_export, 위치 US)
// 서비스 계정 권한: BigQuery 데이터 뷰어 + BigQuery 작업 사용자. 조회 쿼리는 BigQuery 무료 조회량(월 1TB) 안에서 돈다.
const crypto = require("crypto");

function configured() {
  return !!((process.env.GCP_SA_EMAIL || "").trim() && (process.env.GCP_SA_KEY || "").trim() && (process.env.GCP_BILLING_DATASET || "").trim());
}

function pem() {
  const body = String(process.env.GCP_SA_KEY || "").replace(/-----[^-]+-----/g, "").replace(/\\n|\s/g, "");
  return "-----BEGIN PRIVATE KEY-----\n" + body.match(/.{1,64}/g).join("\n") + "\n-----END PRIVATE KEY-----\n";
}

async function accessToken() {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const h = b64({ alg: "RS256", typ: "JWT" });
  const c = b64({ iss: process.env.GCP_SA_EMAIL.trim(), scope: "https://www.googleapis.com/auth/bigquery.readonly", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 });
  const sig = crypto.sign("RSA-SHA256", Buffer.from(h + "." + c), pem()).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + h + "." + c + "." + sig });
  const j = await r.json().catch(() => null);
  if (!j || !j.access_token) throw new Error(`구글 서비스 계정 인증 실패 HTTP ${r.status}: ${(j && (j.error_description || j.error)) || ""}`);
  return j.access_token;
}

// 지난달 1일(한국시간)부터 날짜×서비스×SKU 금액. 내보내기 표가 아직 없으면 { notReady: true }.
// sinceDate(첫 충전일)가 그보다 앞이면 그날부터 지난달 1일 전까지를 날짜 'prior' 한 묶음으로 더 준다 — 충전 잔액을 셀 때 쓴다.
async function fetchGeminiCosts(sinceDate) {
  if (!configured()) throw new Error("GCP_SA_EMAIL·GCP_SA_KEY·GCP_BILLING_DATASET가 설정되어 있지 않습니다.");
  const ds = process.env.GCP_BILLING_DATASET.trim();
  const [project] = ds.split(".");
  const token = await accessToken();
  const k = new Date(Date.now() + 9 * 3600000);
  const from = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const begin = /^\d{4}-\d{2}-\d{2}$/.test(sinceDate || "") && sinceDate < from ? sinceDate : from;
  const sql = "SELECT IF(DATE(usage_start_time, 'Asia/Seoul') < DATE '" + from + "', 'prior', FORMAT_DATE('%Y-%m-%d', DATE(usage_start_time, 'Asia/Seoul'))) AS d, service.description AS svc, sku.description AS sku, currency, " +
    "SUM(cost) AS cost, SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS credits " +
    "FROM `" + ds + ".gcp_billing_export_v1_*` " +
    "WHERE usage_start_time >= TIMESTAMP('" + begin + " 00:00:00', 'Asia/Seoul') " +
    "AND (LOWER(service.description) LIKE '%gemini%' OR LOWER(service.description) LIKE '%generative language%') " +
    "GROUP BY d, svc, sku, currency ORDER BY d";
  const r = await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${project}/queries`, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ query: sql, useLegacySql: false, location: "US", timeoutMs: 20000, maxResults: 5000 }),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = (j && j.error && j.error.message) || "";
    if (/not found|does not match any table/i.test(msg)) return { notReady: true, rows: [] };
    throw new Error(`BigQuery 오류 HTTP ${r.status}: ${msg}`);
  }
  if (!j.jobComplete) throw new Error("BigQuery 조회가 20초 안에 끝나지 않았습니다.");
  const fields = (j.schema && j.schema.fields || []).map((f) => f.name);
  const rows = (j.rows || []).map((row) => { const o = {}; row.f.forEach((c, i) => { o[fields[i]] = c.v; }); return o; })
    .map((o) => ({ date: o.d, service: o.svc, sku: o.sku, currency: o.currency, cost: Number(o.cost) || 0, credits: Number(o.credits) || 0 }));
  return { notReady: false, rows };
}


// 2026-12-13: 구글 클라우드 변환 서버(Cloud Run hwp-render — 한글·Office 대체 변환) 사용량·청구액. 같은 결제 내역 내보내기에서
// Cloud Run·Cloud Build·Artifact Registry 줄을 이번 달·지난달(한국시간) 서비스×SKU로 묶어, 사용량(가격 단위)과 무료 등급 크레딧을 함께 준다.
async function fetchCloudCosts() {
  if (!configured()) throw new Error("GCP_SA_EMAIL·GCP_SA_KEY·GCP_BILLING_DATASET가 설정되어 있지 않습니다.");
  const ds = process.env.GCP_BILLING_DATASET.trim();
  const [project] = ds.split(".");
  const token = await accessToken();
  const k = new Date(Date.now() + 9 * 3600000);
  const from = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth() - 1, 1)).toISOString().slice(0, 10);
  const sql = "SELECT FORMAT_DATE('%Y-%m', DATE(usage_start_time, 'Asia/Seoul')) AS m, service.description AS svc, sku.description AS sku, currency, " +
    "ANY_VALUE(usage.pricing_unit) AS unit, SUM(usage.amount_in_pricing_units) AS qty, " +
    "SUM(cost) AS cost, SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c), 0)) AS credits, " +
    "SUM(IFNULL((SELECT SUM(c.amount) FROM UNNEST(credits) c WHERE c.type = 'FREE_TIER'), 0)) AS free_credits " +
    "FROM `" + ds + ".gcp_billing_export_v1_*` " +
    "WHERE usage_start_time >= TIMESTAMP('" + from + " 00:00:00', 'Asia/Seoul') " +
    "AND service.description IN ('Cloud Run', 'Cloud Build', 'Artifact Registry') " +
    "GROUP BY m, svc, sku, currency ORDER BY m, svc, sku";
  const r = await fetch(`https://bigquery.googleapis.com/bigquery/v2/projects/${project}/queries`, {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ query: sql, useLegacySql: false, location: "US", timeoutMs: 20000, maxResults: 5000 }),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) {
    const msg = (j && j.error && j.error.message) || "";
    if (/not found|does not match any table/i.test(msg)) return { notReady: true, rows: [] };
    throw new Error(`BigQuery 오류 HTTP ${r.status}: ${msg}`);
  }
  if (!j.jobComplete) throw new Error("BigQuery 조회가 20초 안에 끝나지 않았습니다.");
  const fields = (j.schema && j.schema.fields || []).map((f) => f.name);
  const rows = (j.rows || []).map((row) => { const o = {}; row.f.forEach((c, i) => { o[fields[i]] = c.v; }); return o; })
    .map((o) => ({ month: o.m, service: o.svc, sku: o.sku, currency: o.currency, unit: o.unit || "", qty: Number(o.qty) || 0,
      cost: Number(o.cost) || 0, credits: Number(o.credits) || 0, freeCredits: Number(o.free_credits) || 0 }));
  return { notReady: false, rows };
}

module.exports = { configured, fetchGeminiCosts, fetchCloudCosts };

// 보존기간이 지난 생성 파일 삭제 — Vercel Cron이 매일 호출(vercel.json crons)
// Vercel은 CRON_SECRET 환경변수가 있으면 "Authorization: Bearer <CRON_SECRET>"을 실어 부른다.
// 그 밖의 호출은 401. 수동 점검은 ?dry=1(지울 대상만 셈)로, 같은 헤더를 붙여 부른다.

const { cleanupExpired } = require("../lib/store");

module.exports = async (req, res) => {
  const secret = (process.env.CRON_SECRET || "").trim();
  const auth = (req.headers && req.headers.authorization) || "";
  if (!secret || auth !== `Bearer ${secret}`) {
    res.status(401).json({ ok: false, error: "unauthorized" });
    return;
  }
  let dry = false;
  try { dry = new URL(req.url, "http://localhost").searchParams.get("dry") === "1"; } catch (e) { dry = false; }
  try {
    const r = await cleanupExpired({ dryRun: dry });
    console.log(`[cleanup] ${JSON.stringify(r)}`);
    res.status(200).json(Object.assign({ dryRun: dry }, r));
  } catch (e) {
    console.log(`[cleanup] failed: ${e.message}`);
    res.status(500).json({ ok: false, error: e.message });
  }
};

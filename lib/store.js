// 생성 파일 보관 — Vercel Blob(공개 접근 + 무작위 접미사 주소)
// 보존기간(MEDIA_RETENTION_DAYS, 기본 30일)이 지나면 api/cleanup.js(매일 Vercel Cron)가 지운다.

const PREFIX = "media/";

function retentionDays() {
  const n = parseInt(process.env.MEDIA_RETENTION_DAYS || "30", 10);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

function blobConfigured() {
  return !!(process.env.BLOB_READ_WRITE_TOKEN || "").trim();
}

function kstDate(d) {
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// 파일 이름: media/<KST 날짜>/<종류>-<시각>.<확장자> (+ Blob이 무작위 접미사를 붙인다)
async function saveMedia(buffer, { kind, ext, contentType }) {
  if (!blobConfigured()) return { saved: false, reason: "BLOB_READ_WRITE_TOKEN이 없어 파일을 저장하지 않았습니다(Vercel Blob 저장소를 이 프로젝트에 연결해야 함)." };
  const { put } = require("@vercel/blob");
  const now = new Date();
  const hhmmss = new Date(now.getTime() + 9 * 3600 * 1000).toISOString().slice(11, 19).replace(/:/g, "");
  const pathname = `${PREFIX}${kstDate(now)}/${kind}-${hhmmss}.${ext}`;
  const r = await put(pathname, buffer, { access: "public", contentType, addRandomSuffix: true });
  const expires = new Date(now.getTime() + retentionDays() * 86400 * 1000);
  return { saved: true, url: r.url, downloadUrl: r.downloadUrl || `${r.url}?download=1`, pathname: r.pathname, expiresKst: kstDate(expires) };
}

// 보존기간이 지난 파일 삭제. dryRun이면 지울 대상만 센다.
async function cleanupExpired({ dryRun = false } = {}) {
  if (!blobConfigured()) return { ok: false, reason: "BLOB_READ_WRITE_TOKEN 없음" };
  const { list, del } = require("@vercel/blob");
  const cutoff = Date.now() - retentionDays() * 86400 * 1000;
  let cursor;
  let scanned = 0, deleted = 0, keptBytes = 0;
  const toDelete = [];
  // "gemini-media/"는 서버 이름을 바꾸기 전(2026-12-01) 시험 파일이 남은 경로 — 함께 정리한다.
  for (const prefix of [PREFIX, "gemini-media/"]) {
    cursor = undefined;
    do {
      const page = await list({ prefix, cursor, limit: 1000 });
      for (const b of page.blobs) {
        scanned++;
        if (new Date(b.uploadedAt).getTime() < cutoff) toDelete.push(b.url);
        else keptBytes += b.size || 0;
      }
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
  }
  if (!dryRun) {
    for (let i = 0; i < toDelete.length; i += 100) {
      await del(toDelete.slice(i, i + 100));
      deleted += Math.min(100, toDelete.length - i);
    }
  }
  return { ok: true, retentionDays: retentionDays(), scanned, expired: toDelete.length, deleted, keptFiles: scanned - toDelete.length, keptMB: Math.round(keptBytes / 1048576 * 10) / 10 };
}

module.exports = { saveMedia, cleanupExpired, blobConfigured, retentionDays };

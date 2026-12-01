# gemini-media-mcp

Google Gemini API로 이미지(Nano Banana)와 음원(Lyria)을 만드는 MCP 서버. 포니링크 기반기술사업부문.

## 도구

| 도구 | 하는 일 |
|---|---|
| `gemini_generate_image` | 이미지 생성·편집(참조 이미지 주소). 모델: Nano Banana 2.1(기본)·2 Lite·Pro·2(구형). 화면비 14종, 해상도 512·1K·2K·4K |
| `gemini_generate_music` | 음원 생성. Lyria 3.5(전곡·보컬·가사, 기본)·Lyria 3 Clip(30초)·Lyria 3 Pro(구형). MP3, WAV(3.5만) |
| `gemini_media_status` | 키·저장소 설정 여부, 보존기간, 쓸 수 있는 모델, 저장 파일 수·용량(비밀값 미반환) |

생성 파일은 Vercel Blob에 공개 주소(무작위 접미사)로 저장하고, `MEDIA_RETENTION_DAYS`(기본 30일)가 지나면
매일 03:17(KST) Vercel Cron(`/api/cleanup`)이 지운다.

## 환경변수

| 이름 | 내용 |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio API 키(결제 등록 필요 — 이미지·Lyria 모두 무료 등급 없음) |
| `BLOB_READ_WRITE_TOKEN` | Vercel Blob 저장소를 프로젝트에 연결하면 자동 생성 |
| `MEDIA_RETENTION_DAYS` | 보존기간(일), 기본 30 |
| `CRON_SECRET` | 정리 작업 호출 확인값(Vercel Cron이 Authorization 헤더로 보냄) |
| `MCP_GATE_KEYS`, `MCP_GATE_MODE` | 접근 게이트(`?k=`) |

## 로컬 시험

```bash
npm install
GEMINI_API_KEY=... node scripts/smoketest.js          # 과금 없음
GEMINI_API_KEY=... node scripts/smoketest.js image    # 실제 생성 1회(약 $0.034)
```

# media-gen-mcp

이미지·음원 생성 API를 한 서버로 묶은 MCP 서버. 포니링크 기반기술사업부문.
새 생성 API를 붙일 때는 `lib/<회사>.js` 하나와 Vercel 환경변수만 더한다 — 커넥터를 다시 등록할 필요가 없다.

## 도구

| 도구 | 하는 일 |
|---|---|
| `media_generate_image` | 이미지 생성·편집. 엔진 `gpt`(OpenAI GPT Image)·`gemini`(Google Nano Banana 2.1 기본, 2 Lite·Pro)·`auto`. 화면비 14종, 해상도 512·1K·2K·4K |
| `media_generate_music` | 음원 생성. Google Lyria 3.5(전곡·보컬·가사, 기본)·Lyria 3 Clip(30초)·Lyria 3 Pro(구형). MP3, WAV(3.5만) |
| `media_status` | 엔진별 키·경로, 저장소·보존기간, 쓸 수 있는 Gemini 모델, 저장 파일 수·용량(비밀값 미반환) |

### 엔진 자동 선택(`engine=auto`)

1. 4K·구글 검색 참고·GPT 경로 미설정(참조 편집은 OPENAI_API_KEY 필요) → gemini
2. GPT가 그대로 못 내는 화면비·해상도(1:1·3:2·2:3, 1K·2K 1:1 밖) → gemini
3. 참조 이미지 2장 이상(합성·일관성) → gemini, 1장(부분 수정) → gpt(/images/edits)
4. 프롬프트에 글자(따옴표)·도식·아이콘·로고·차트 등 → gpt
5. 그 밖(사진풍·일반) → gemini

사용자가 엔진을 지정하면 그대로 따르되, 그 엔진이 못 하는 조건이면 gemini로 만들고 이유를 결과에 적는다.

## 파일 보관

생성 파일은 Vercel Blob(공개 주소, 무작위 접미사)에 저장하고 `MEDIA_RETENTION_DAYS`(기본 30일)가 지나면
매일 03:17(KST) Vercel Cron(`/api/cleanup`)이 지운다.

## 환경변수

| 이름 | 내용 |
|---|---|
| `GEMINI_API_KEY` | Google AI Studio API 키(결제 등록 필요 — 이미지·Lyria 모두 무료 등급 없음) |
| `OPENAI_API_KEY` | 있으면 OpenAI Images API를 직접 부른다(편집 포함). 2026-12-01 등록 |
| `OPENAI_IMAGE_MCP_URL` | `OPENAI_API_KEY`가 없을 때만 쓰는 예비 경로(기존 openai-image-mcp, `?k=` 포함). 키가 있으면 쓰이지 않음 |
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

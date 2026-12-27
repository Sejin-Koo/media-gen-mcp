# media-gen-mcp

이미지·음원·음성·효과음 생성과 받아쓰기 API를 한 서버로 묶은 MCP 서버. 포니링크 기반기술사업부문.
새 생성 API를 붙일 때는 `lib/<회사>.js` 하나와 Vercel 환경변수만 더한다 — 커넥터를 다시 등록할 필요가 없다.

## 도구

| 도구 | 하는 일 |
|---|---|
| `media_generate_image` | 이미지 생성·편집. 엔진 `gpt`(OpenAI GPT Image)·`gemini`(Google Nano Banana 2.1 기본, 2 Lite·Pro)·`auto`. 화면비 14종, 해상도 512·1K·2K·4K |
| `media_generate_music` | 음원 생성. Google Lyria 3.5(전곡·보컬·가사, 기본)·Lyria 3 Clip(30초)·Lyria 3 Pro(구형). MP3, WAV(3.5만). `engine=elevenlabs`면 ElevenLabs Music(유료 플랜 전용 — 무료 플랜은 402) |
| `media_generate_speech` | ElevenLabs 음성 합성. `text` 한 목소리 낭독, `dialogue` 여러 목소리 대화(최대 10목소리). 모델 eleven_v4(기본)·v4 turbo·v3·multilingual v2·flash v2.5. MP3·WAV |
| `media_generate_sound_effect` | ElevenLabs 효과음 0.5~30초, 반복(loop) 가능. 길이를 정하면 1초 약 20크레딧, 안 정하면 약 100크레딧(2026-12-10 실측) |
| `media_transcribe` | ElevenLabs Scribe 받아쓰기(공개 음성·영상 주소·유튜브) — 화자 구분·시각, 전문 .txt 저장 |
| `media_list_voices` | ElevenLabs 목소리 찾기(`mine` 바로 쓸 수 있는 목소리 / `library` 공유 라이브러리 — 무료 플랜은 API로 못 씀) |
| `media_usage` | 호출 수·추정 비용·차감 크레딧, 회사별 실제 청구액(`openai_actual`·`gemini_actual`), ElevenLabs 구독 크레딧(`elevenlabs_actual`) |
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
| `ELEVENLABS_API_KEY` | ElevenLabs API 키(헤더 `xi-api-key`). 2026-12-10 등록, 무료 플랜(월 10,000크레딧·비상업·공개 시 표기) |
| `KV_REST_API_URL`·`KV_REST_API_TOKEN` | 사용 기록 저장소(Upstash Redis `agent-relay-usage`를 접두어 KV로 연결하면 자동). 키 `media:log`에 최근 5,000건만 남김 |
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

## 사용량 기록 (2026-12-01)

생성 호출마다(성공·실패) 회사·모델·크기·토큰 사용량·추정 비용·호출 키 이름을 Redis 목록 `media:log`에 한 줄씩 남기고, `media_usage` 도구가 모아 보여 준다(운영 현황 대시보드의 '이미지·음원 생성 사용량' 카드가 이 도구를 부름).

- 비용은 추정이다. GPT는 응답의 토큰 사용량 × 공개 단가(`lib/openai.js` `GPT_PRICES` — 단가를 확인한 모델만), Gemini 이미지·음원은 1장·1곡 정가표(`lib/gemini.js`). 실패 호출은 0으로 센다.
- 실제 청구액은 OpenAI·Google 결제 화면이 기준이다. OpenAI는 관리자 키(api.usage.read)가 있어야 API로 실제 비용을 읽을 수 있고, Gemini API는 실제 청구액을 읽는 API가 없다.
- 용량: 최근 5,000건만 남는다(약 1.5MB 이하).

## ElevenLabs (2026-12-10)

- 구독 크레딧제라 호출당 추가 비용은 0으로 기록하고, 응답 헤더 `character-cost`(차감 크레딧)를 사용 기록 `cr`에 남긴다.
- 무료 플랜 실측: TTS·대화·효과음·받아쓰기 정상 / 음악 402 / 라이브러리 목소리 402(라이브러리에서 '저장'해 내 목록에 보여도 마찬가지).
- 44.1kHz WAV는 Pro 이상 — `format=wav`면 44.1kHz를 먼저 시도하고 막히면 24kHz로 만든다.
- 동시 요청 상한은 무료 2건(응답 헤더 `maximum-concurrent-requests`).

## cloud_actual (2026-12-13)

`media_usage(group_by="cloud_actual")` — 구글 클라우드 변환 서버(Cloud Run `hwp-render`, web-reader-mcp/cloudrun-hwp — 한글 쪽 그림·Office 대체 변환)의 Cloud Run·Cloud Build·Artifact Registry 실제 사용량·청구액을 같은 결제 내역 BigQuery 내보내기(`GCP_BILLING_DATASET`)에서 읽는다. 이번 달·지난달(한국시간 월) 서비스×SKU별 사용량(가격 단위)·사용액·크레딧(무료 등급 FREE_TIER 포함)·차감 후 청구액, Cloud Run 무료 등급(요청 기반 결제: 180,000 vCPU초·360,000 GiB초·요청 200만 건) 대비 사용률. 1시간 캐시. 운영 현황 대시보드가 이 값을 그린다.

## 1.5.0 (2026-12-28) — 말없이 바뀌던 값 고침

- 목록에 없는 화면비·해상도·모델, 범위 밖 숫자는 **과금 전에 거절**한다. 대화 음성에 못 쓰는 모델, ElevenLabs 음원 WAV, 가사+연주곡 동시 지정도 거절.
- 모델이 못 내는 해상도는 요청보다 큰 것 중 가장 가까운 크기로(전에는 늘 최대 크기 — 512 요청이 4K).
- Lyria에 준 가사·연주곡·길이는 프롬프트에 글로 넣는다. 적용하지 못한 지정은 결과에 적는다.
- 저장에 실패하면 한 번 더 시도하고, 이미지는 3MB까지 응답에 실으며, 전달하지 못하면 오류로 돌려준다.
- 받아쓰기: 한 사람이 길게 말해도 1분 뒤 문장 끝(늦어도 2분)마다 시각을 붙인다. 고유명사 100개 초과분은 알린다.
- `gemini_actual` 충전 잔액은 첫 충전일부터의 사용액을 모두 뺀다. 하루 평균은 결제 내역 금액으로 낸다.
- 사용량 표는 200행까지, 목소리 찾기(mine)는 용도(use_case)도 거른다.

모의 시험(과금 없음): `node scripts/mocktest.js`

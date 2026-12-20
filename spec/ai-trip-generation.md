# ai-trip-generation AI 行程產生

## User Story

作為旅人，我想在送出問卷後由 AI 自動產生完整日行程，並在等待時看到旅遊感動畫，以便快速得到可編輯的行程草稿。

## Acceptance criteria

- 後端以英文 prompt、要求繁中內容，產生符合 Zod schema 的行程 JSON（每天約 3–8 節點）
- AI 模型為 Google Gemini（`GEMINI_API_KEY` / `GEMINI_MODEL`）；**不以 PRD 的 Claude 為準**
- Zod 驗證失敗時 service 內部重試（format correction）；rate limit 交外層重試/錯誤
- Gemini 呼叫使用 `responseMimeType: application/json`、`maxOutputTokens: 32768`；模型名稱含 `gemini-2.5-flash` 時設 `thinkingConfig.thinkingBudget: 0`，避免思考 token 佔用輸出額度導致 JSON 被截斷
- `finishReason` 為 `MAX_TOKENS` 時視為輸出截斷：內部重試改走 truncation retry，只要求從頭重出完整 JSON，不把半截回應貼回 prompt；Zod / JSON 語法錯誤仍走 format correction
- 截斷重試與格式修正共用最多 3 次內部嘗試；用完仍失敗則丟 `AIValidationError`
- 非同步閘門 `isAsyncGenerationEnabled()`：`INNGEST_EVENT_KEY` 有值，或 `INNGEST_DEV=1` 時，送 Inngest 事件 `trip/generate.requested`，回傳 `202` + DB `jobId`；trip `status=generating` → function 內 job `processing` → 寫入後 `ready` / job `done`，最終失敗為 `failed`
- `INNGEST_EVENT_KEY` 與 `INNGEST_DEV` 都空：同步呼叫 Gemini，`201` 回傳完整 trip
- 可選 Redis cache（與佇列分開）：`TRIP_REDIS_STORAGE_REDIS_URL` 有值時，相同 user + structured input hash、TTL 600 秒命中則不重打 AI；URL 空時 get 回 `null`、set 為 no-op，不連 `localhost:6379`
- `inngest.send` 失敗：該 trip 與 `ai_generation_jobs` 列標 `failed`
- 事件 id 使用 `aIGenerationJob.id`，同一 job 只跑一次
- `AIRateLimitError` 交給 Inngest 重試（總共 3 次執行）；重試耗盡由 `onFailure` 標 failed
- `AIValidationError`（內部 Zod 重試已用完）以 `NonRetriableError` 結束，不再整段重跑
- `generateTrip` 放在獨立 step，後續存檔重試不重打 Gemini
- Frontend 訂閱 Supabase Realtime（trips 狀態）並以 `GET /api/jobs/:id` 為 fallback
- 產生中顯示旅遊主題等待動畫（非制式 spinner）

## Usage scenarios

- **有 Inngest 的建立。** `INNGEST_EVENT_KEY` 或 `INNGEST_DEV=1`。送出問卷。Expected: `202`、job `pending`，function 改 `processing`，寫入行程後 job `done`、trip `ready`。In scope.
- **無 Inngest 的建立。** 兩個環境變數都空。送出問卷。Expected: 同步 Gemini，`201` 回完整 trip。In scope.
- **送事件失敗。** Inngest send reject。Expected: trip 與 job 標 `failed`，API 500。In scope.
- **快取命中。** Redis URL 有值且 `bypassCache` 不是 true。Expected: 不呼叫 Gemini，仍 `replaceTripFromAi` 並標 job done。In scope.
- **快取未命中。** Redis URL 有值。Expected: 呼叫 Gemini 後以 TTL 600 寫入快取。In scope.
- **沒有 Redis 仍走 Inngest。** URL 空、Inngest 有開。Expected: 略過快取，仍非同步產生。In scope.
- **Rate limit。** Gemini 丟 `AIRateLimitError`。Expected: Inngest 重試；三次執行都失敗後 `onFailure` 標 failed。In scope.
- **驗證失敗。** 內部 Zod 重試用完丟 `AIValidationError`。Expected: `NonRetriableError`，不再整段重跑，job/trip failed。In scope.
- **輸出截斷。** Gemini 回 `finishReason: MAX_TOKENS` 且 JSON 無法通過驗證。Expected: 內部以 truncation retry 重打，不附上半截 JSON；三次都截斷則 `AIValidationError`，行程 `failed`。In scope.
- **重複事件。** 同一 `aIGenerationJob.id` 再送一次。Expected: 只執行一次。In scope.
- **Dev Server 沒開。** `INNGEST_DEV=1` 但本機 Dev Server 沒在聽。Expected: send 失敗，trip/job failed。In scope.
- **產生中重新載入。** trip 仍是 `generating` 時重新開啟行程頁。Expected: LoadingAnimation；完成後靠 Realtime 或 `GET /api/jobs/:id` 更新。In scope.
- **重新產生走同一條非同步路徑** 見 [trip-regenerate.md](./trip-regenerate.md)：一律 `bypassCache: true`。In scope（行為定義在該 spec，實作共用 function）。

## Open questions

None.

## Out of scope

- Claude Sonnet（PRD 原文；本專案已改 Gemini）
- Bull Board、BullMQ、常駐 worker、Vercel Daemon、preview 專用 worker
- 備選景點 API、時間軸 PATCH、離線 IndexedDB、分享 / PDF
- LoadingAnimation 外觀
- regenerate 備註送進 prompt（sync 與舊 worker 都沒接；見 trip-regenerate）
- 版本歷史 / snapshot
- 改寫 PRD 全文

## Related specs

- [trip-regenerate.md](./trip-regenerate.md)：重新產生共用 `isAsyncGenerationEnabled()`、`enqueueTripGeneration` 與同一個 Inngest function；regenerate 傳 `bypassCache: true`。

## Technical choice

- `@google/genai`（Gemini）取代 PRD 的 Claude
- Inngest（`inngest` / `inngest/next`）取代 BullMQ。事件 `trip/generate.requested`。serve 於 `src/app/api/inngest/route.ts`，`maxDuration = 60`
- Redis 只做 AI 結果快取，不再當 queue broker。Production：Upstash；本機可選 Docker Redis 或 Upstash。URL 空則快取 no-op
- 無 Inngest 設定時保留同步 Gemini 路徑，不需要 Dev Server 也能 `yarn dev`

## Implementation

- Edit layer: 應用程式 route 與 `src/lib`（consumer）。沒有多產品共用元件。
- Shared consumers that must not change: 備選景點 API、時間軸 PATCH、離線同步、分享 / PDF、LoadingAnimation、`GET /api/jobs/:id` 回應形狀、行程頁輪詢。
- Features to build: prompt 組裝、Gemini 呼叫、Zod 驗證與重試、Inngest function、可選 Redis cache、loading UI、Realtime 訂閱
- Expected UI: 行程頁在 `generating` 時全頁 `LoadingAnimation`（既有，不改外觀）
- Apps and routes to change:
  - `src/lib/services/ai-generation.service.ts`
  - `src/lib/services/cache.service.ts`
  - `src/lib/redis.ts`
  - `src/lib/inngest/client.ts`
  - `src/lib/inngest/functions/generate-trip.ts`
  - `src/lib/queue/enqueue.ts`（改送 Inngest；保留 DB job 列）
  - `src/app/api/inngest/route.ts`
  - `src/app/api/trips/route.ts`, `src/app/api/jobs/[id]/route.ts`
  - `src/components/trip/LoadingAnimation.tsx`（既有）
  - `docs/AI_Prompt_Design.md`（prompt 來源，既有）
- 移除：`src/lib/queue/queue.ts`、`worker/`、`Dockerfile.worker`、`Dockerfile.worker.dockerignore`、`vercel.json` daemon、`bullmq` 依賴

## Feature toggles, APIs, and permissions

- Env: `GEMINI_API_KEY`, `GEMINI_MODEL` (optional), `TRIP_REDIS_STORAGE_REDIS_URL` (optional cache only), `INNGEST_EVENT_KEY`, `INNGEST_SIGNING_KEY`（雲端驗證 serve）, `INNGEST_DEV=1`（本機 Dev Server）, `DATABASE_URL`
- `isAsyncGenerationEnabled()`：event key 非空，或 `INNGEST_DEV` 為 `1` / `true`
- `POST /api/trips` — create + generate（async `202` 或 sync `201`）
- `GET /api/jobs/:id` — job status fallback（回應形狀不變）
- `POST /api/inngest` — Inngest serve
- Auth required for create
- Supabase Realtime replication on `trips` (manual project setting) — *TBD* if enabled in all envs
- Production async 需要 Inngest event key + signing key。Redis 只在要快取時才需要，不再需要 Daemon

## Public interface

- `generateTrip(input: TripInput): Promise<TripResponse>`
- `TripResponseSchema` / `TripEventSchema`
- `createTrip(userId, input)` — sync orchestration
- `isAsyncGenerationEnabled(): boolean`
- `enqueueTripGeneration(tripId, userId, input, options?)` — 寫 job 列並 `inngest.send`；回傳 DB job id
- `runTripGeneration(data)` — Inngest function 呼叫的產生流程（快取、Gemini、`replaceTripFromAi`、job 狀態）
- `markTripGenerationFailed(data, message)` — `onFailure` 與 send 失敗共用
- Cache key: `trip:{userId}:{hash(structuredInput)}`
- Errors: `AIRateLimitError`, `AIValidationError`；驗證失敗包成 Inngest `NonRetriableError`
- Event: `{ name: "trip/generate.requested", id: jobId, data: { tripId, userId, input, jobId, bypassCache? } }`

## Implementation steps

1. Schema + prompt templates (generate / format correction)
2. Gemini client + internal validation retries
3. Optional Redis cache（與 queue 分離；無 URL 則 no-op）
4. Sync create path + async Inngest path（共用閘門）
5. Inngest function 以 `replaceTripFromAi` 寫入 days/events，更新 trip 與 job 狀態
6. Loading UI + Realtime / job polling on trip page（既有）

## Test plan

### Unit test

- `generateTrip` success / validation retry / rate-limit error / `MAX_TOKENS` truncation retry without format correction
- Cache get/set key hashing；URL 空時不碰 Redis
- `isAsyncGenerationEnabled`：只有 event key、只有 `INNGEST_DEV`、兩者皆空
- `enqueueTripGeneration` 送 `trip/generate.requested`、event id 為 job id、帶 `bypassCache`；send 失敗標 trip/job failed
- `runTripGeneration`：快取命中略過 Gemini；`bypassCache` 仍打 Gemini；無 Redis URL 略過快取；`AIValidationError` 為 non-retriable；成功時 `replaceTripFromAi` 且 job `done`
- Trip create repository mapping from AI response
- LoadingAnimation renders progress copy

### Integration / manual test

### Scope summary
- App: Next.js API + Inngest function（本機 Dev Server 或 Inngest Cloud；不再使用 Vercel Daemon）
- Key paths: `src/lib/services/ai-generation.service.ts`, `src/lib/inngest/`, `src/lib/queue/enqueue.ts`, `src/lib/redis.ts`, `src/app/api/trips/`, `src/app/api/inngest/`, `src/app/api/jobs/`

### Feature / behavior summary
- 問卷送出後 AI 產生完整行程
- 有 Inngest 設定時背景產生；沒有時同步產生
- Redis 只做短 TTL 快取，可獨立關閉
- 等待畫面為旅遊插畫風格
- Production：Vercel 部署 Next.js；Inngest Cloud 呼叫 `/api/inngest`；Upstash Redis 僅快取

### Prerequisites
- Local: [`yarn dev` → http://localhost:3000]
- Local async: `INNGEST_DEV=1`，另開 `npx inngest-cli@latest dev` 指到 `http://localhost:3000/api/inngest`
- Production: Vercel env 含 `INNGEST_EVENT_KEY`、`INNGEST_SIGNING_KEY`、`DATABASE_URL`、`GEMINI_API_KEY`；要快取再加 `TRIP_REDIS_STORAGE_REDIS_URL`
- Auth / tenant / test data: QA 帳號 `justinsqa01@gmail.com`（已登入）；有效 `GEMINI_API_KEY`；*TBD* E2E 是否允許打真實 Gemini 或需 fixture

### E2E test cases

#### TC-01 — 同步產生（無 Inngest）
1. 確認 `INNGEST_EVENT_KEY` 與 `INNGEST_DEV` 都空
2. 完成 onboarding 送出
**Expected:** 一段時間後進入行程詳情，可見多日 Tab 與節點

#### TC-02 — 產生中等待畫面
1. 以 Inngest 建立行程使 status 為 generating（或減速網路）
2. 開啟該行程頁
**Expected:** 顯示 LoadingAnimation 與進度文案，非空白頁

#### TC-03 — 非同步產生（Inngest Dev Server）
1. `INNGEST_DEV=1` 且 Dev Server 指到 `/api/inngest`
2. 完成 onboarding 送出
**Expected:** 建立請求為 202；行程先顯示等待動畫，完成後 status 為 ready 並看得到節點

### Negative / edge cases (optional)
- AI 驗證連續失敗：行程 `failed`，Inngest 不整段重跑
- AI 輸出被 `MAX_TOKENS` 截斷：內部重試不走 format correction；耗盡後行程 `failed`
- Rate limit：Inngest 重試；耗盡後行程 `failed`
- Dev Server 沒開：建立失敗，行程標 failed

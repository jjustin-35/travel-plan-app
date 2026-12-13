# trip-regenerate 重新產生行程

## User Story

作為旅人，我想在現有行程上重新觸發 AI（可附備註做局部調整），以便在不重填問卷的情況下得到更新後的行程。

## Acceptance criteria

- 行程頁可觸發「重新產生」；可附使用者備註
- `POST /api/trips/:id/regenerate`：完整重產或帶 notes 的局部修改（回傳整份 JSON，保留未改節點 id）
- Regenerate 進行中：UI 鎖定節點編輯；server 拒絕手動 PATCH（409）
- Inngest function 或同步寫入結果時不走 LWW client_version 檢查，寫入後 `trips.version` 遞增
- 產生中顯示等待動畫；完成後時間軸更新

## Usage scenarios

- **有 Inngest 的重新產生。** 與建立共用 `isAsyncGenerationEnabled()`。Expected: `202` + `jobId`，事件 `bypassCache: true`，完成後整份行程覆蓋且 version 遞增。In scope.
- **無 Inngest 的重新產生。** Expected: 同步 Gemini，回傳更新後的 trip。In scope.
- **送事件失敗。** Expected: trip 標 `failed`（與建立相同）。In scope.
- **進行中改手動編輯。** Expected: UI 鎖定或 PATCH 409，不蓋過產生中的結果。In scope.
- **備註送進 prompt。** 路由可收 `notes`，但 sync 與非同步都尚未把 notes 放進 `generateTrip`。Out of scope（這次佇列遷移不補）.

## Open questions

None.

## Out of scope

- 版本歷史 / 還原上一版（Nice to Have）
- Diff-only API（一律整份行程覆蓋）
- 把 `notes` 接進 Gemini prompt（既有缺口，不在這次佇列遷移）
- 備選景點、離線同步、分享 / PDF

## Related specs

- [ai-trip-generation.md](./ai-trip-generation.md)：共用非同步閘門、`enqueueTripGeneration` 與 Inngest function `trip/generate.requested`。重新產生固定 `bypassCache: true`。

## Technical choice

None（Gemini regenerate context block；見 `AI_Prompt_Design.md`）。非同步執行見 ai-trip-generation 的 Inngest，不再使用 BullMQ。

## Implementation

- Features to build: regenerate API、prompt context、UI trigger + notes、lock while processing
- Expected UI: 行程頂部「重新產生」；可輸入備註；進行中 LoadingAnimation
- Apps and routes to change:
  - `src/app/api/trips/[id]/regenerate/route.ts`
  - `src/lib/services/ai-generation.service.ts`
  - `src/app/(app)/trips/[id]/page.tsx`

## Feature toggles, APIs, and permissions

- Auth + ownership
- `POST /api/trips/:id/regenerate` body: optional `{ notes?: string, input?: TripInput }`；未傳 `input` 時由現有 trip 欄位組裝
- 與 `POST /api/trips` 共用 `isAsyncGenerationEnabled()`（`INNGEST_EVENT_KEY` 或 `INNGEST_DEV=1` 才非同步）。不再讀 `REDIS_URL`

## Public interface

- `generateTrip(input, …)` with regenerate context (`currentTrip` + `userNotes`)
- Regenerate route updates trip days/events and status
- Trip page: regenerate control disables edit gestures while `generating`/`processing`

## Implementation steps

1. Regenerate prompt context block
2. API route + job/sync write path
3. Block PATCH while processing
4. Trip page UI + loading + Realtime refresh

## Test plan

### Unit test

- Regenerate prompt includes notes + preserves id instructions
- PATCH rejected when job processing
- Service overwrite increments version

### Scope summary
- App: Next.js PWA（非同步見 `ai-trip-generation` 的 Inngest；Upstash Redis 只做快取，regenerate 會 bypass）
- Key paths: `src/app/api/trips/[id]/regenerate/`, `src/lib/services/ai-generation.service.ts`, trip detail page
- Related specs: [ai-trip-generation.md](./ai-trip-generation.md)
### Feature / behavior summary
- 一鍵重產或依備註局部調整
- 進行中鎖定手動編輯
- 完成後整份行程更新

### Prerequisites
- Local: [`npm run dev` → http://localhost:3000]
- Auth / tenant / test data: QA 帳號 `justinsqa01@gmail.com`（已登入）、`ready` 行程；Gemini 可用

### E2E test cases

#### TC-01 — 完整重新產生
1. 開啟行程，觸發重新產生（不附備註或清空備註）
2. 等待完成
**Expected:** 行程內容更新為新版本；status 回到 ready

#### TC-02 — 附備註局部修改
1. 重新產生並輸入備註（如「多安排美食」）
2. 等待完成
**Expected:** 行程更新且與備註相關的調整可見；無關節點盡量保留

#### TC-03 — 產生中不可編輯
1. 在 regenerate 進行中嘗試編輯節點
**Expected:** UI 鎖定或儲存失敗提示，不破壞 regenerating 結果

### Negative / edge cases (optional)
- Regenerate 失敗：行程標記 failed 或保留舊資料並提示重試（依實作）

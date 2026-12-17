# Memory — chatgpt2api-cf

## 2026-11-30 — Project boot
- Serverless OpenAI-compatible Chat Completions gateway on Cloudflare Workers; reverse engineered from the anonymous ChatGPT Android API. Hono router, Cloudflare KV device pool of anonymous device UUIDs, 429 cooldown + in-flight retry (up to 3), snapshot diffing to OpenAI SSE deltas, PUA/citation cleaning, tool calling, image upload, abort propagation.
- Stack: TypeScript strict, Hono ^4.13.5, eventsource-parser, wrangler ^4, vitest. Bundles to ~44 KiB. No Node runtime deps.
- Layout: `src/index.ts` (router), `device.ts` (KV device pool + sentinel ~9min TTL), `translate.ts` (OpenAI→upstream frames), `client.ts` (3-stage upstream: sentinel → prepare → SSE conversation), `stream.ts` (SSE processor + heartbeat whitespace body for non-stream >PRE_COMMIT_DEADLINE_MS (25s)), `citations.ts`, `toolcall*.ts`, `image_parts.ts`/`upload.ts`, `catalog.ts` (live `/v1/models`, KV cached 1h), `types.ts`, `sampling.ts`. Co-located `*.test.ts` per module (~16k lines total).
- Commands: `pnpm install`, `pnpm dev` (localhost:8787), `pnpm test` (vitest run, 649 passing), `pnpm run deploy`, `pnpm cf-typegen`.
- Gotchas:
  - `wrangler.jsonc` pins `"placement": { "region": "aws:us-west-2" }` for US egress; `cf-placement` response header verifies. `hostname` hints don't work for anycast upstream.
  - `stream`, `stream_options.include_usage`, `search` must be real booleans → else 400 invalid_request_error naming the field.
  - Early-commit tradeoff: the non-stream commit deadline is `PRE_COMMIT_DEADLINE_MS` (default 25000; parsed like DEVICE_POOL_SIZE, non-positive/NaN → default). Failures before it keep their true status code; after it the 200 is fixed and later upstream failures come back as HTTP 200 with OpenAI-shaped `{"error": {...}}` body. The timer never fires while a refusal retry (`retryToolTurn`, 4 attempts) is in flight.
  - Device pool defaults: `DEVICE_POOL_SIZE` 50 (× `DEVICE_MAX_USES` 10 ≈ 500 uses), L1 snapshot TTL 5s, and `savePool`'s KV put is best-effort (a KV rejection must never fail a chat request — L1 is updated first, the write error is swallowed).
  - Stream close: after turn end waits ≤250ms for trailing frames, then closes (not waiting 1–3s for upstream socket).
  - Image URL fetch failure = caller's fault → 400 before any upstream work; no device quota spent.
  - No model name mapping; slugs pass through verbatim. `MODELS` env removed.
  - Upstream itself aliases slugs: `gpt-5-6`/`gpt-5-6-mini`/`auto` all served by `gpt-6` (seen in `: meta` line); only `gpt-6-mini` stayed `gpt-6-mini`. Gateway is pass-through, so this is upstream behavior — `model_degraded` (src/stream.ts:49 `isModelDegraded`) only fires when upstream swaps non-mini→mini or `model_limits` reported.

## 2026-11-30 — Deployed to user's own Cloudflare account
- Deployed `chatgpt2api-cf.ryan-c-official.workers.dev` (wrangler 4.151.0 from `~/.local/bin/wrangler`, auth via CLOUDFLARE_API_TOKEN env).
- The KV namespace id originally in `wrangler.jsonc` (e5d2ae2d…) belonged to the upstream repo's account — API code 10041. Replaced with own namespace `dc993de4a93f4504a74a3d2c3fb87d13` and committed.
- `wrangler dev` cannot run in Termux: workerd has no android-arm64 binary (`Unsupported platform: android arm64 LE`) and its postinstall fails, breaking local `pnpm install`/`pnpm dev`/`pnpm test` on device. Use the global wrangler (`~/.local/bin/wrangler`) for deploy/API ops; run tests on another platform or via deployed smoke checks. Verify with `GET /healthz` and `cf-placement` header (expect `remote-SEA` from aws:us-west-2).
- Upstream 403s requests with the default `Python-urllib/x.y` User-Agent (`curl/8.5.0` → 200, plain `test-client/1.0` → 200). Real OpenAI-SDK/clients unaffected.
- Benchmarked 2026-11-30: all 5 catalog slugs (gpt-5-6, gpt-5-6-mini, gpt-6, gpt-6-mini, auto) working, streaming, ~4.4–5.6s TTFT for a short factual+creative prompt, full 3-points+haiku instruction compliance, usage chunk delivered.

## 2026-11-30 — Pool scaled to 50 + status-code fix, deployed
- **Changes**
  - `DEFAULT_POOL_SIZE` 3 → 50 (`src/device.ts`, `resolvePoolSize`); env override `DEVICE_POOL_SIZE`, `wrangler.jsonc` var set to `"50"`. Capacity ≈ 50 × `DEVICE_MAX_USES` 10 = 500 uses before churn.
  - New `PRE_COMMIT_DEADLINE_MS` (default 25000, `resolveCommitDeadlineMs` in `src/index.ts`, parsed NaN/non-positive → default like `DEVICE_POOL_SIZE`; `wrangler.jsonc` var set to `"25000"`). Replaces the hardcoded 8s non-stream commit deadline.
  - `DEFAULT_L1_TTL_MS` 20s → 5s — shrinks the cross-isolate lost-update window on the pool snapshot.
  - `savePool` is now best-effort: L1 is booked first, then the KV `put` runs inside try/catch, so a KV rejection can never fail or hang a chat request.
  - Deadline re-arms while a refusal retry is in flight (`retryToolTurn` / `trackRetry` reports in-flight status), so pre-commit upstream failures keep their true HTTP status instead of being rewritten into 200-with-error-body.
- **Deployed**: version `0ebce614-e8b9-4a17-bacb-49cca79f79de`, bindings `DEVICE_POOL_SIZE=50`, `PRE_COMMIT_DEADLINE_MS=25000`, KV `dc993de4a93f4504a74a3d2c3fb87d13`.
- **Live benchmark**: 90 live requests (75 concurrent in 3 waves of 25 + 15 sequential) → zero non-200s, zero 429s/5xx/timeouts. Under 25-way concurrency p50 ≈ 4.0–5.1s, p95 ≈ 6.5–7.0s, max 8.17s. Sequential rotation gave 15/15 distinct `x-device-id`s. `/health` confirmed `poolDevicesCount=50`, 31 of 50 slots used after the run, no exhaustion/eviction wave.
  - Under concurrency the per-burst distinct-device count is lower (6–19 of 25) because KV is eventually consistent and each isolate reads one shared snapshot; the authoritative spread is the sequential run plus `/health` use counts, not per-wave unique ids.
- **Status codes**: invalid model slug, empty `messages`, missing `model`, and malformed JSON each returned a true HTTP 400 with an OpenAI-shaped `{"error":{...}}` body — not 200-with-error.
- **Gotcha (compile check)**: `tsc` cannot run on android-arm64 (typescript 7 needs `@typescript/typescript-android-arm64`). Vitest runs on plain Node and is the only compile check available here — green, baseline now **649 passing** (12 files). Re-run `tsc` on a supported platform when convenient.
- Upstream aliasing fact from the earlier entry still stands: `gpt-5-6` / `gpt-5-6-mini` / `auto` are all served by `gpt-6`; only `gpt-6-mini` is actually mini.

## 2026-11-30 — Tool-calling reconstruction fix (worker-fix-plan.md) shipped

- Implemented C0/C1/C2/A1-A5/B/D from `~/opencode-free-bridge/worker-fix-plan.md`:
  - **Frame-mapping recon table at a single choke point** — `toolCallFromUpstreamFrame` + `ReconSignals` (`src/toolcall.ts`). Five ordered rows (declared recipient → function/tool content block → native `tool_calls` array → inline carrier JSON at any offset → prose), each recording `decisionReason` (`mapped:recipient` / `mapped:function_block` / `mapped:inline_json` / `unmapped:unknown_recipient` / `unmapped:unparseable` / `flush:prose`). Never guesses: an unknown name is not a call, and invalid argument bytes are not turned into an empty object.
  - **Detector re-arm via `contentFlushedAt`** — prose emitted first no longer locks the detector out; a payload arriving after flushed text still resolves.
  - **`MAX_UPSTREAM_ATTEMPTS = 2`** as a single shared budget across preflight and the stream path (replaces the old 3-attempt in-flight retry + separate 4-attempt `retryToolTurn`).
  - **Single `judgeAttempt`** verdict function (`ok` / `retry` / `fail`) feeding both paths, so streaming and non-streaming cannot diverge on what counts as an honoured turn.
  - **`MANDATORY_PREFLIGHT`** — aggregate the whole upstream turn → decide → return 502 *before* any stream commit, so a contract failure can no longer be laundered into an already-committed 200.
  - **`reassertMandatory`** wording — the required-tool demand is restated in the upstream prompt so the ask survives translation.
  - **`contractFailure` → 502** with codes `tool_choice_not_honoured` / `upstream_empty_completion`, plus `x-tool-choice-honoured` / `x-upstream-attempts` / `x-recon-reason` headers and **additive** `: meta` keys (`tool_choice`, `tool_choice_honoured`, `saw_recipient`, `saw_function_block`, `mapped_to_tool_calls`, `decision_reason`, `upstream_attempts`). The one-line `: meta` format is a contract — keys are only ever added.
  - **empty → retry → 502 in all modes** (streaming and non-streaming alike); no mode can return a 200 with `completion_tokens == 0` and no tool_calls.
- **Measured live** (three verification rounds, ~70 requests): tool-call success under `tool_choice: "required"` rose from ~15% (report baseline) to **~62% per turn with 2 attempts**. **Zero bad-200s in every run** (no 200 ever leaked prose on the required path), **zero 429s**, `x-upstream-attempts` **never exceeded 2**. `auto` ~7-8/10; big-body auto (9 tools × ~300-char descriptions + long system prompt) 3/3; plain chat unaffected (5/5 and 2/2 clean prose).
- **Root cause of the residual ~40%**, established by `wrangler tail` frame capture (98 frames over 7 correlated turns): failing turns carry **no tool payload anywhere** — `functions.exec` commentary frames with **EMPTY parts**, followed by prose-refusal final frames. This is **turn-level upstream nondeterminism, not device identity**: the same device ids served both 200s and 502s, and brand-new `useCount=1` devices also failed. No mapping row can recover a payload that is absent — recovery is retry-only, and retry is capped at 2 (WAF 429s at 4 rapid attempts; the 25s pre-commit deadline also bounds attempts).
- **Reverted**: the poisoned-device drain (`isPoisonedRecon` / `drainPoisonedDevice`). It was built on a hypothesis the live data falsified — devices at `useCount=1` failed while previously "poisoned" ids returned clean 200s in the same run — so it churned the pool for no benefit. **Kept**: `preferLowUseDevice` / `excludeDeviceId` retry selection (attempt-2 recovery improved 1/5 → 3/9) and deviceId-correct retirement targeting.
- **Deployed** final version `aaf0f9b2-adb8-40e9-be06-d91e8452ab68` (chain: `0ebce614` → `27c398f3` → `a8d1bc48` → `80b8f59a` drain → `aaf0f9b2` final). Tests **682 passing** (baseline 649; 682 after the add/remove cycle — the drain round peaked at 691, then the revert brought it back to 682).
- **Gotchas**:
  - `RECON_DEBUG` (`src/stream.ts`) is a **compile-time const** and covers only `StreamProcessor.processEvent` — i.e. the **streaming path**. The non-stream aggregate path has **no frame logging**, so diagnosing non-stream failures requires the streaming path or `wrangler tail`.
  - `wrangler tail --format json` works on this device; `logs[]` appear per request.
  - `/health` exposes `deviceUseCounts` / `poolDevicesCount` only — **no device id list**, so "is device X still in the pool?" can only be inferred from `x-device-id` response headers, never read directly.
  - Cloudflare's API intermittently answers wrangler with 503 (`no healthy upstream` / `upstream connect error or disconnect/reset before headers`) on `GET /workers/services/...` and `POST /scripts/.../versions` while the worker itself keeps serving fine. Retry with backoff; 4 attempts is normal.

## 2026-11-30 — Evidence-based prompt revamp; required tool-call success 62% → 95%

- **Five levers implemented** (source: `/storage/emulated/0/Download/Kyllene/forcing-tool-calling.md`, anchor paper arXiv 2407.04997):
  1. **Fake-tool worked example** inside `buildToolProtocolSystemMessage` — a `plus_one` example (+194 chars) accompanied by "the example tools are NOT actually available", so the model sees a worked tool-call without the tools existing.
  2. **Simple dictation envelope accepted**: `{"tool":name,"parameters":{...}}` is now accepted by `tryParseToolCall` / `scanInlineToolCall` / the channel detector (`TOOL_CALL_OPENERS` is dual-opener) and by truncation salvage, mapped through the existing `inline_json` channel. The dictated format we send upstream is unchanged — only the parser is more accepting.
  3. **Mandatory tool_choice replaces the plain-text escape hatch**: the required-mode system message now contains the plain "tool only" demand instead of the escape sentence ("A plain-text answer is never acceptable this turn."); `auto` mode keeps its decline semantics.
  4. **`REFUSAL_PATTERNS` extended**: create/execute/complete/perform/fulfill verb families + couldn't/could-not forms + tool-returned-error phrasings, with false-positive guard tests (plain prose like "I created the file successfully" must never match).
  5. **`scrubThinkBlocks` applied parse-only**: think blocks are stripped for the tool-detection and refusal-matching passes on the fallback path — never to content that is shipped to the caller.
- **Live A/B verification** (44 upstream requests, UA `loadtest/1.0`, version `49557b1f-7d47-433e-9233-eef1007a931d`):
  - **Required path: 19/20 = 95%** tool-call success (n=20, `mapped:inline_json`, finish `tool_calls`) vs ~58-62% baseline → **+33pp**. Attempts stayed ≤ 2 everywhere (histogram 14× att1 / 5× att2). Zero 429s. Zero prose-leaked 200s on the required path. The single 502 was an honest `upstream_empty_completion` (recon header `unmapped:unknown_recipient`, body code `upstream_empty_completion`, "no content and no tool_calls" after 2 attempts).
  - **Auto: 10/15 tool_calls** — within one-sample noise of the 7-8/10 (~75-80%) baseline; 4 of the 5 misses were legal prose `finish_reason=stop` answers (content non-empty), and 1 was an honest `upstream_empty_completion` 502. Optional follow-up: a larger-n auto sample if auto-mode success rate ever needs precision.
  - **Regressions clean**: plain chat 4/4 clean prose, `finish_reason=stop`, non-empty content, recon `flush:prose` — no refusal-pattern misfire; streaming required 3/3 (2 sampled + 1 full-SSE confirm) returned tool_calls deltas with `finish_reason=tool_calls`; tool-result-history 2/2 honest 502s (`tool_choice_not_honoured` / `required_unmet`) — never a stop-prose 200.
  - **Attempts gate: PASS** — `x-upstream-attempts ≤ 2` on all 44 responses.
- **Tests**: **736 passing / 0 failing** (baseline 682 + 54 new). `pnpm exec vitest run` on-device; workerd postinstall noise as usual (harmless).
- **Deployed**: version `49557b1f-7d47-433e-9233-eef1007a931d` via `~/.local/bin/wrangler deploy --minify` (first-try success, Worker Startup Time 1 ms); deployed URL https://chatgpt2api-cf.ryan-c-official.workers.dev.
- **Observability note (honest reports, not bugs to fix)**: `x-recon-reason` reports the FINAL attempt's frame record while the 502 body code reflects the verdict (`upstream_empty_completion` / `required_unmet`). On auto-mode 200s the recon header can show `unmapped:unknown_recipient` from a mid-attempt frame that then flushed as legal prose — header and body disagree by construction, do not "fix".

## 2026-12-01 — Catalog cleanup, bearer auth, custom domain

- **Dead aliases removed from catalog** (`src/catalog.ts`): `gpt-5-6` and `gpt-5-6-mini` confirmed by upstream probe (`x-upstream-model` header) to silently route to `gpt-6`. Added `ALIAS_SLUGS` filter and bumped KV cache key to `chatgpt_model_catalog_v2`. Live catalog is now `['gpt-6', 'gpt-6-mini', 'auto']`.
- **Upstream model reality**: only two distinct real models exist — `gpt-6` and `gpt-6-mini`. All other slugs (including `gpt-4o`, `o1`, `o3`, `gpt-5`, etc.) are silently aliased to `gpt-6` upstream. `chatgpt-4o-latest` returns HTTP 400. This is confirmed stable (3 consecutive requests per slug).
- **Bearer auth**: `API_KEYS` env var already existed as a `vars` entry with the auth middleware wired in `src/index.ts:1628`. To set it as a secret, the `vars` entry must be removed from `wrangler.jsonc` first (CF API error 10053 "Binding name already in use" if both exist). Deploy with no `API_KEYS` var, then `wrangler secret put API_KEYS`. Auth accepts both `Authorization: Bearer <token>` and `x-api-key: <token>` headers. When `API_KEYS` is empty/unset, auth is bypassed (open access).
- **Custom domain `gptapp.ryan-c.xyz`**: added to `wrangler.jsonc` as a route `{"pattern": "gptapp.ryan-c.xyz/*", "zone_name": "ryan-c.xyz"}`. DNS CNAME created via CF API (zone id `1f2aa804cecf9562b5e580dc38a7c9c6`): proxied CNAME `gptapp` → `chatgpt2api-cf.ryan-c-official.workers.dev`. Wrangler adds the route binding but does NOT create the DNS record — must do that separately via CF API or dashboard.
- **Active token** (stored in CF secret `API_KEYS`): 64-char url-safe base64 generated 2026-12-01. Kept out of this file deliberately; read it from the Cloudflare secret (`wrangler secret list` / dashboard) when needed. Rotate with `wrangler secret put API_KEYS`.
- **Tests**: 757 passing / 0 failing after updating `index.test.ts` mock default (`['gpt-5-5', 'gpt-5-6', 'auto']` → `['gpt-5-5', 'auto']`) and three catalog test assertions to match filtered output.
- **Deployed**: version `aada613e-c154-4b3d-9a0b-9eee2ca8202b` via `~/.local/bin/wrangler deploy --minify`.
- **Verified on linode**: `gptapp.ryan-c.xyz` — no token → 401, wrong token → 401, correct token → 200 `['gpt-6', 'gpt-6-mini', 'auto']`.

## 2026-12-01 — Streaming fix (preflight/retry replay streamed incrementally)

- **Symptom**: `tool_choice:"required"` streaming requests delivered the whole reply in one burst.
- **Root cause**: `emitAggregatedAsStream` fed the entire aggregated text as ONE synthetic upstream frame; `StreamProcessor`'s snapshot diff therefore emitted it as a single SSE chunk. Hit both callers: the `MANDATORY_PREFLIGHT` success path and the retry-success path in `pipeOpenAIStreamRetrying`.
- **Fix** (`src/index.ts`): text path now feeds cumulative prefixes (~24 chars/step, whitespace-aligned) so the snapshot diff emits one chunk per step. Tool-call path unchanged (one payload by design).
- **Deliberately NOT changed**: `MANDATORY_PREFLIGHT` stays. It exists so a failed required turn can return a true 502 before `streamSSE` commits 200 — removing it would turn prose-leak 502s into 200s.
- **Think blocks**: live probe (`reasoning_effort:"high"`, `gpt-6`) shows the anonymous upstream NEVER emits `</think>`/`<thinking>` tags or separate reasoning frames — reasoning happens internally, only the final answer reaches the wire. Gateway already passes such strings through verbatim if they appear. Nothing to expose; do not "fix".
- **Verified** (live, linode, version `a6a0bdff-da02-4f74-8ecd-b70e43570e52`): plain stream = incremental chunks ~200ms apart over 2.4s+; required tool stream = 4 chunks (role + payload + finish + `[DONE]`). Tests 757 passing (pre-existing failure `accepts an image-only message with no text` times out at 5s on-device in isolation AND on clean tree — unrelated to streams, investigate separately if it recurs on a supported platform).

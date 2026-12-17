# AGENTS.md — chatgpt2api-cf

Serverless OpenAI-compatible chat completions gateway on Cloudflare Workers (Hono + KV), reverse engineered from the anonymous ChatGPT Android API.

## Before work
Read `.agents/state.md` (current status), then `.agents/memory.md` (decisions, gotchas). House rules in `.agents/README.md`.

## Key paths
- `src/index.ts` — Hono router / entry
- `src/device.ts` — KV device pool, sentinel refresh, 429 cooldown
- `src/translate.ts` — OpenAI messages → upstream frames
- `src/client.ts` — 3-stage upstream client (sentinel → prepare → SSE)
- `src/stream.ts`, `src/citations.ts` — SSE delta processing, citation cleaning
- `src/toolcall*.ts` — OpenAI tool calling support
- `src/upload.ts`, `src/image_parts.ts` — image pipeline
- `src/catalog.ts` — live `/v1/models` (KV cache 1h)

## Commands
- `pnpm install`
- `pnpm dev` — wrangler dev on :8787
- `pnpm test` — vitest run (baseline 649 passing)
- `pnpm run deploy`
- `pnpm cf-typegen` — regen worker types

## Conventions
- TypeScript strict; tests co-located as `*.test.ts` (vitest).
- Cloudflare-only runtime: no Node APIs; Web-standard fetch/streams only.
- Upstream API is reverse-engineered and volatile — change upstream frames/headers with care and verify with tests.

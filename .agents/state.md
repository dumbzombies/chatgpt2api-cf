# State — 2026-12-01

## Goal
Production-ready OpenAI-compatible gateway on Cloudflare Workers — authenticated, correct catalog, high tool-call reliability.

## Progress
- **Continuation-aware tool-call prompting** shipped and live-verified (required success 62% → 95%).
- **Five prompt levers** active: fake worked example, dictation envelope parser, mandatory-only demand, extended refusal patterns, scrubThinkBlocks parse-only.
- **Catalog cleaned**: `gpt-5-6` and `gpt-5-6-mini` removed (`ALIAS_SLUGS` filter, KV key `chatgpt_model_catalog_v2`). Live catalog: `['gpt-6', 'gpt-6-mini', 'auto']`.
- **Bearer auth active**: `API_KEYS` set as CF secret. Auth middleware at `src/index.ts:1628` accepts `Authorization: Bearer` or `x-api-key`; bypassed when unset.
- **Custom domain**: `gptapp.ryan-c.xyz` live — proxied CNAME + wrangler route in `wrangler.jsonc`.
- **Streaming fix shipped** (version `a6a0bdff-da02-4f74-8ecd-b70e43570e52`): `tool_choice:"required"` and retry-success streaming now emit incrementally (cumulative-prefix snapshots in `emitAggregatedAsStream`). `MANDATORY_PREFLIGHT` kept for 502 correctness. Think blocks confirmed upstream-invisible (no `</think>` on the anonymous API wire).
- **Tests**: 757 passing (1 pre-existing on-device timeout: `accepts an image-only message with no text`, fails on clean tree too).
- **Deployed**: version `a6a0bdff-da02-4f74-8ecd-b70e43570e52`.
- **Verified on linode**: 401 without/wrong token, 200 with correct token on `gptapp.ryan-c.xyz`; streaming incremental (~200ms chunk spacing), required tool stream = 4 chunks.

## Blockers
None.

## Next actions
None outstanding.

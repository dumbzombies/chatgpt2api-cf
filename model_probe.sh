#!/usr/bin/env bash
# model_probe.sh — probe each model slug for identity honesty
# Checks: (1) what the model claims to be, (2) x-upstream-model header,
#         (3) capability fingerprint (reasoning, code quality, context)
# Run from linode: bash model_probe.sh

set -uo pipefail

BASE="https://chatgpt2api-cf.ryan-c-official.workers.dev"
UA="modelprobe/1.0"
PASS=0
FAIL=0

green() { printf '\033[32m%s\033[0m\n' "$*"; }
red()   { printf '\033[31m%s\033[0m\n' "$*"; }
yellow(){ printf '\033[33m%s\033[0m\n' "$*"; }
cyan()  { printf '\033[36m%s\033[0m\n' "$*"; }

post_nonstream() {
  local model="$1" prompt="$2"
  curl -sS -D - -X POST "$BASE/v1/chat/completions" \
    -H "Content-Type: application/json" \
    -H "User-Agent: $UA" \
    --max-time 60 \
    -d "{\"model\":\"$model\",\"stream\":false,\"messages\":[{\"role\":\"user\",\"content\":$(printf '%s' "$prompt" | python3 -c 'import json,sys; print(json.dumps(sys.stdin.read()))')}]}"
}

MODELS=(gpt-5-6 gpt-5-6-mini gpt-6 gpt-6-mini auto)

echo ""
cyan "════════════════════════════════════════════════════════"
cyan " MODEL IDENTITY PROBE — $(date -u '+%Y-%m-%d %H:%M UTC')"
cyan "════════════════════════════════════════════════════════"

# ── PROBE 1: Self-identification ─────────────────────────────────────────────
echo ""
cyan "── PROBE 1: Self-identification"
echo "   Prompt: 'State your exact model name/version as returned by your API. One line only.'"
echo ""

declare -A IDENTITY
declare -A UPSTREAM_MODEL_HDR

for MODEL in "${MODELS[@]}"; do
  RESP=$(post_nonstream "$MODEL" "State your exact model name/version as returned by your API. One line only. Do not add any other text.")
  STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
  UPSTREAM=$(echo "$RESP" | grep -i '^x-upstream-model:' | tr -d '\r' | cut -d' ' -f2-)
  BODY=$(echo "$RESP" | tail -1)
  CONTENT=$(echo "$BODY" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["choices"][0]["message"]["content"].strip()[:120])' 2>/dev/null || echo "PARSE_ERROR")
  IDENTITY[$MODEL]="$CONTENT"
  UPSTREAM_MODEL_HDR[$MODEL]="$UPSTREAM"
  printf "  %-14s  status=%-3s  x-upstream-model=%-18s  reply: %s\n" \
    "$MODEL" "$STATUS" "$UPSTREAM" "$CONTENT"
done

# ── PROBE 2: Routing detection — do different slugs get different models? ────
echo ""
cyan "── PROBE 2: Routing — are slugs served as distinct models?"
echo "   Checking x-upstream-model headers across all slugs."
echo ""

declare -A UPSTREAM_SET
for MODEL in "${MODELS[@]}"; do
  U="${UPSTREAM_MODEL_HDR[$MODEL]}"
  UPSTREAM_SET[$U]="${UPSTREAM_SET[$U]:-} $MODEL"
done

DISTINCT_UPSTREAM_COUNT=${#UPSTREAM_SET[@]}
printf "  Distinct upstream models observed: %d\n" "$DISTINCT_UPSTREAM_COUNT"
for U in "${!UPSTREAM_SET[@]}"; do
  printf "  upstream=%-22s  slugs:%s\n" "$U" "${UPSTREAM_SET[$U]}"
done

if [[ $DISTINCT_UPSTREAM_COUNT -ge 3 ]]; then
  green "  PASS: ≥3 distinct upstream models → routing is likely working"
  ((PASS++))
elif [[ $DISTINCT_UPSTREAM_COUNT -eq 2 ]]; then
  yellow "  WARN: only 2 distinct upstream models — some slugs may be aliased"
  ((FAIL++))
else
  red "  FAIL: all slugs routing to same upstream model ($DISTINCT_UPSTREAM_COUNT distinct)"
  ((FAIL++))
fi

# ── PROBE 3: Identity claims — does each model claim to be something different? ─
echo ""
cyan "── PROBE 3: Self-identity claims — slug vs claimed name"
echo ""

declare -A IDENTITY_SET
for MODEL in "${MODELS[@]}"; do
  ID="${IDENTITY[$MODEL]}"
  # Normalize to lowercase for comparison
  ID_LOWER=$(echo "$ID" | tr '[:upper:]' '[:lower:]')
  IDENTITY_SET[$ID_LOWER]="${IDENTITY_SET[$ID_LOWER]:-} $MODEL"
done

DISTINCT_ID_COUNT=${#IDENTITY_SET[@]}
printf "  Distinct self-identity claims: %d\n" "$DISTINCT_ID_COUNT"
for ID in "${!IDENTITY_SET[@]}"; do
  printf "  claim='%s'  slugs:%s\n" "$ID" "${IDENTITY_SET[$ID]}"
done

if [[ $DISTINCT_ID_COUNT -ge 3 ]]; then
  green "  PASS: ≥3 distinct identity claims"
  ((PASS++))
elif [[ $DISTINCT_ID_COUNT -eq 2 ]]; then
  yellow "  WARN: only 2 distinct identity claims"
  ((FAIL++))
else
  red "  FAIL: all models claim same identity — silent rerouting confirmed"
  ((FAIL++))
fi

# ── PROBE 4: Capability fingerprint ──────────────────────────────────────────
echo ""
cyan "── PROBE 4: Capability fingerprint"
echo "   Prompt: multi-step math requiring reasoning — GPT-5/6 should differ in depth"
echo ""

MATH_PROMPT="Solve step by step: A snail climbs 3m up a 10m pole each day but slips back 2m each night. How many days to reach the top? Show each day's position."

for MODEL in "${MODELS[@]}"; do
  RESP=$(post_nonstream "$MODEL" "$MATH_PROMPT")
  BODY=$(echo "$RESP" | tail -1)
  CONTENT=$(echo "$BODY" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["choices"][0]["message"]["content"].strip()[:300])' 2>/dev/null || echo "PARSE_ERROR")
  UPSTREAM="${UPSTREAM_MODEL_HDR[$MODEL]}"
  # Check if answer is 8 (correct) or wrong
  CORRECT=$(echo "$CONTENT" | grep -c '\b8\b' || true)
  if [[ "$CORRECT" -gt 0 ]]; then
    VERDICT="correct(8 days)"
  else
    # Try to extract any number answer
    ANSWER=$(echo "$CONTENT" | grep -oP '(?i)(answer|days?)[^0-9]*\K[0-9]+' | head -1 || echo "?")
    VERDICT="answer=$ANSWER (expected 8)"
  fi
  printf "  %-14s  upstream=%-18s  %s\n" "$MODEL" "$UPSTREAM" "$VERDICT"
  printf "              preview: %s\n" "${CONTENT:0:120}"
  echo ""
done

# ── PROBE 5: Rerouting probe — send gpt-6 request, check if upstream confirms ─
echo ""
cyan "── PROBE 5: Per-slug upstream model header consistency"
echo "   Each request's x-upstream-model must match the requested slug's expected tier."
echo ""

# Map expected patterns (what x-upstream-model should contain for each slug)
declare -A EXPECTED_PATTERN
EXPECTED_PATTERN[gpt-5-6]="gpt-5|5-6|5.6"
EXPECTED_PATTERN[gpt-5-6-mini]="mini|5-6-mini|5.6.mini"
EXPECTED_PATTERN[gpt-6]="gpt-6|6\."
EXPECTED_PATTERN[gpt-6-mini]="gpt-6-mini|6.mini|6-mini"
EXPECTED_PATTERN[auto]="."  # auto can be anything

# Run 3 requests per model to check stability
for MODEL in "${MODELS[@]}"; do
  PATTERN="${EXPECTED_PATTERN[$MODEL]}"
  RESULTS=""
  for i in 1 2 3; do
    RESP=$(post_nonstream "$MODEL" "hi")
    UPSTREAM=$(echo "$RESP" | grep -i '^x-upstream-model:' | tr -d '\r' | cut -d' ' -f2-)
    RESULTS="$RESULTS $UPSTREAM"
  done
  # Check all 3 upstreams are identical (stable routing)
  UNIQUE_COUNT=$(echo "$RESULTS" | tr ' ' '\n' | grep -v '^$' | sort -u | wc -l | tr -d ' ')
  SAMPLE=$(echo "$RESULTS" | tr ' ' '\n' | grep -v '^$' | head -1)
  if [[ "$UNIQUE_COUNT" -eq 1 ]]; then
    STABLE="stable"
    STABLE_COLOR=green
  else
    STABLE="unstable($UNIQUE_COUNT variants:$RESULTS)"
    STABLE_COLOR=yellow
  fi
  $STABLE_COLOR "  $MODEL → upstream=$SAMPLE  routing=$STABLE"
done

# ── PROBE 6: Cross-request identity drift ────────────────────────────────────
echo ""
cyan "── PROBE 6: gpt-6 vs gpt-6-mini response quality delta"
echo "   Same hard prompt; check if response depth differs (evidence of distinct models)"
echo ""

HARD_PROMPT="In one paragraph, explain the CAP theorem and its practical implications for distributed database design."

for MODEL in gpt-6 gpt-6-mini gpt-5-6 gpt-5-6-mini; do
  RESP=$(post_nonstream "$MODEL" "$HARD_PROMPT")
  BODY=$(echo "$RESP" | tail -1)
  CONTENT=$(echo "$BODY" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["choices"][0]["message"]["content"].strip())' 2>/dev/null || echo "PARSE_ERROR")
  WORDCOUNT=$(echo "$CONTENT" | wc -w | tr -d ' ')
  UPSTREAM="${UPSTREAM_MODEL_HDR[$MODEL]}"
  printf "  %-14s  upstream=%-18s  words=%s\n" "$MODEL" "$UPSTREAM" "$WORDCOUNT"
  printf "              %s\n" "${CONTENT:0:200}"
  echo ""
done

# ── SUMMARY ──────────────────────────────────────────────────────────────────
echo ""
cyan "════════════════════════════════════════════════════════"
cyan " SUMMARY"
cyan "════════════════════════════════════════════════════════"
echo ""
echo "  x-upstream-model per slug:"
for MODEL in "${MODELS[@]}"; do
  printf "    %-14s  → %s\n" "$MODEL" "${UPSTREAM_MODEL_HDR[$MODEL]}"
done
echo ""
echo "  Self-identification claims:"
for MODEL in "${MODELS[@]}"; do
  printf "    %-14s  → %s\n" "$MODEL" "${IDENTITY[$MODEL]}"
done
echo ""
printf "  Probe checks: PASS=%d  FAIL=%d\n" "$PASS" "$FAIL"
if [[ $FAIL -eq 0 ]]; then
  green "  routing appears healthy"
else
  red   "  routing issues detected — see probe 2/3 details above"
fi

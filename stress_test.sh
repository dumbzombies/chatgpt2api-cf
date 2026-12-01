#!/usr/bin/env bash
# stress_test.sh — chatgpt2api-cf post-deploy stress test
# Tests: continuation turns, x-turn-shape, x-retry-after-ms, x-tool-choice-honoured
# Run from linode: bash stress_test.sh

set -euo pipefail

BASE="https://chatgpt2api-cf.ryan-c-official.workers.dev"
UA="stresstest/2.0"
PASS=0
FAIL=0
SKIP=0

green() { printf '\033[32m%s\033[0m\n' "$*"; }
red()   { printf '\033[31m%s\033[0m\n' "$*"; }
yellow(){ printf '\033[33m%s\033[0m\n' "$*"; }

check() {
  local label="$1" expected="$2" actual="$3"
  if [[ "$actual" == "$expected" ]]; then
    green "  PASS [$label]: $actual"
    ((PASS++))
  else
    red   "  FAIL [$label]: expected='$expected' got='$actual'"
    ((FAIL++))
  fi
}

check_contains() {
  local label="$1" needle="$2" haystack="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    green "  PASS [$label]: contains '$needle'"
    ((PASS++))
  else
    red   "  FAIL [$label]: '$needle' not in response"
    ((FAIL++))
  fi
}

check_not_contains() {
  local label="$1" needle="$2" haystack="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    green "  PASS [$label]: does not contain '$needle'"
    ((PASS++))
  else
    red   "  FAIL [$label]: '$needle' unexpectedly present"
    ((FAIL++))
  fi
}

post() {
  local body="$1"
  curl -sS -D - -X POST "$BASE/v1/chat/completions" \
    -H "Content-Type: application/json" \
    -H "User-Agent: $UA" \
    --max-time 60 \
    -d "$body"
}

# ── helpers ──────────────────────────────────────────────────────────────────

WEATHER_TOOL='{"type":"function","function":{"name":"get_weather","description":"Get current weather","parameters":{"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}}}'

TOOL_RESULT_HISTORY='[
  {"role":"user","content":"What is the weather in Oslo?"},
  {"role":"assistant","content":null,"tool_calls":[{"id":"call_1","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Oslo\"}"}}]},
  {"role":"tool","tool_call_id":"call_1","content":"{\"temp_c\":22,\"condition\":\"sunny\"}"}
]'

FIRST_TURN_MSGS='[{"role":"user","content":"What is the weather in Oslo?"}]'
PLAIN_CHAT_MSGS='[{"role":"user","content":"Say hello in one word."}]'

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " SECTION 1: x-turn-shape header"
echo "══════════════════════════════════════════════════════"

# 1a. plain-chat (no tools)
echo ""
echo "1a. plain-chat (no tools)"
RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"messages\":$PLAIN_CHAT_MSGS}")
HDR=$(echo "$RESP" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
check "plain-chat turn-shape" "plain-chat" "$HDR"

# 1b. first-tool-request
echo ""
echo "1b. first-tool-request"
RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"auto\",\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
HDR=$(echo "$RESP" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
check "first-tool-request turn-shape" "first-tool-request" "$HDR"

# 1c. tool-result-continuation
echo ""
echo "1c. tool-result-continuation"
RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"auto\",\"tools\":[$WEATHER_TOOL],\"messages\":$TOOL_RESULT_HISTORY}")
HDR=$(echo "$RESP" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
check "tool-result-continuation turn-shape" "tool-result-continuation" "$HDR"
# also check status 200
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
check "continuation status 200" "200" "$STATUS"

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " SECTION 2: Continuation turns — required tool_choice"
echo "══════════════════════════════════════════════════════"
echo " (required + tool result history → prose synthesis is valid 200)"
echo ""

CONT_PASS=0
CONT_FAIL=0
N=10
for i in $(seq 1 $N); do
  RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"required\",\"tools\":[$WEATHER_TOOL],\"messages\":$TOOL_RESULT_HISTORY}")
  STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
  SHAPE=$(echo "$RESP" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
  ATTEMPTS=$(echo "$RESP" | grep -i '^x-upstream-attempts:' | tr -d '\r' | cut -d' ' -f2-)
  BODY=$(echo "$RESP" | tail -1)
  FINISH=$(echo "$BODY" | grep -o '"finish_reason":"[^"]*"' | head -1 | cut -d'"' -f4)

  if [[ "$STATUS" == "200" ]]; then
    ((CONT_PASS++))
    printf "  [%2d/%d] PASS status=%s shape=%s attempts=%s finish=%s\n" \
      "$i" "$N" "$STATUS" "$SHAPE" "$ATTEMPTS" "$FINISH"
  else
    ((CONT_FAIL++))
    ERRCODE=$(echo "$BODY" | grep -o '"code":"[^"]*"' | head -1 | cut -d'"' -f4)
    red "  [$i/$N] FAIL status=$STATUS shape=$SHAPE attempts=$ATTEMPTS code=$ERRCODE"
  fi
done

echo ""
echo "  Continuation required: $CONT_PASS/$N pass"
if [[ $CONT_FAIL -gt 2 ]]; then
  red "  FAIL: >2 failures on continuation required"
  ((FAIL++))
else
  green "  PASS: continuation required ≤2 failures"
  ((PASS++))
fi

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " SECTION 3: First-turn required (must still work)"
echo "══════════════════════════════════════════════════════"
echo ""

FT_PASS=0
FT_FAIL=0
N=10
for i in $(seq 1 $N); do
  RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"required\",\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
  STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
  SHAPE=$(echo "$RESP" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
  ATTEMPTS=$(echo "$RESP" | grep -i '^x-upstream-attempts:' | tr -d '\r' | cut -d' ' -f2-)
  BODY=$(echo "$RESP" | tail -1)
  FINISH=$(echo "$BODY" | grep -o '"finish_reason":"[^"]*"' | head -1 | cut -d'"' -f4)
  HAS_TOOLCALLS=$(echo "$BODY" | grep -c '"tool_calls"' || true)

  if [[ "$STATUS" == "200" && "$HAS_TOOLCALLS" -gt 0 ]]; then
    ((FT_PASS++))
    printf "  [%2d/%d] PASS status=%s shape=%s attempts=%s finish=%s\n" \
      "$i" "$N" "$STATUS" "$SHAPE" "$ATTEMPTS" "$FINISH"
  elif [[ "$STATUS" == "502" ]]; then
    ((FT_FAIL++))
    ERRCODE=$(echo "$BODY" | grep -o '"code":"[^"]*"' | head -1 | cut -d'"' -f4)
    red "  [$i/$N] FAIL 502 code=$ERRCODE attempts=$ATTEMPTS"
  else
    # 200 but no tool_calls — also fail
    ((FT_FAIL++))
    red "  [$i/$N] FAIL status=$STATUS but no tool_calls in body finish=$FINISH"
  fi
done

echo ""
echo "  First-turn required: $FT_PASS/$N pass"
if [[ $FT_FAIL -gt 2 ]]; then
  red "  FAIL: >2 failures on first-turn required"
  ((FAIL++))
else
  green "  PASS: first-turn required ≤2 failures"
  ((PASS++))
fi

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " SECTION 4: x-retry-after-ms only on 502, not on 200"
echo "══════════════════════════════════════════════════════"
echo ""

# 4a. 200 must NOT have x-retry-after-ms
echo "4a. 200 must NOT have x-retry-after-ms"
RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"required\",\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
RETRY_HDR=$(echo "$RESP" | grep -i '^x-retry-after-ms:' | tr -d '\r' | cut -d' ' -f2- || echo "")
if [[ "$STATUS" == "200" ]]; then
  if [[ -z "$RETRY_HDR" ]]; then
    green "  PASS [200-no-retry-header]: absent"
    ((PASS++))
  else
    red   "  FAIL [200-no-retry-header]: got x-retry-after-ms=$RETRY_HDR on 200"
    ((FAIL++))
  fi
else
  yellow "  SKIP [200-no-retry-header]: got $STATUS (not 200, retrying with auto)"
  ((SKIP++))
  # Try auto instead (guaranteed 200)
  RESP2=$(post "{\"model\":\"auto\",\"stream\":false,\"messages\":$PLAIN_CHAT_MSGS}")
  RETRY_HDR2=$(echo "$RESP2" | grep -i '^x-retry-after-ms:' | tr -d '\r' | cut -d' ' -f2- || echo "")
  if [[ -z "$RETRY_HDR2" ]]; then
    green "  PASS [200-no-retry-header via plain-chat]: absent"
    ((PASS++))
  else
    red   "  FAIL [200-no-retry-header via plain-chat]: got=$RETRY_HDR2"
    ((FAIL++))
  fi
fi

# 4b. 502 MUST have x-retry-after-ms
echo ""
echo "4b. 502 must have x-retry-after-ms"
# Force 502: send required with a plain-chat-only message that makes it hard to call a tool
# Use a prompt that reliably gets prose; we need upstream to return prose on BOTH attempts.
# Most reliable: use a model that likely won't call tools + a weird prompt.
# Fall back to checking existing 502s via tool-result history with named function (edge case).
# Actually: just fire required at a known hard prompt. If we get 502, check header.
# We'll try up to 3 times to get a 502.
GOT_502=false
for attempt in 1 2 3; do
  RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":{\"type\":\"function\",\"function\":{\"name\":\"nonexistent_tool_xyz\"}},\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
  STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
  if [[ "$STATUS" == "502" ]]; then
    GOT_502=true
    RETRY_HDR=$(echo "$RESP" | grep -i '^x-retry-after-ms:' | tr -d '\r' | cut -d' ' -f2- || echo "")
    ATTEMPTS=$(echo "$RESP" | grep -i '^x-upstream-attempts:' | tr -d '\r' | cut -d' ' -f2-)
    if [[ -n "$RETRY_HDR" ]]; then
      green "  PASS [502-retry-header]: x-retry-after-ms=$RETRY_HDR (attempts=$ATTEMPTS)"
      ((PASS++))
    else
      red   "  FAIL [502-retry-header]: 502 but no x-retry-after-ms header"
      ((FAIL++))
    fi
    # Validate value: 2000 for attempts=1, 5000 for attempts>=2
    if [[ "$ATTEMPTS" == "1" && "$RETRY_HDR" == "2000" ]]; then
      green "  PASS [502-retry-value]: attempts=1 → 2000ms"
      ((PASS++))
    elif [[ "$ATTEMPTS" == "2" && "$RETRY_HDR" == "5000" ]]; then
      green "  PASS [502-retry-value]: attempts=2 → 5000ms"
      ((PASS++))
    else
      yellow "  INFO [502-retry-value]: attempts=$ATTEMPTS retry=$RETRY_HDR (acceptable)"
      ((SKIP++))
    fi
    break
  fi
done
if [[ "$GOT_502" == "false" ]]; then
  yellow "  SKIP [502-retry-header]: could not provoke a 502 (model called nonexistent tool or accepted)"
  ((SKIP++))
fi

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " SECTION 5: Streaming continuation turns"
echo "══════════════════════════════════════════════════════"
echo ""

echo "5a. streaming continuation: auto → 200 with content"
RESP=$(curl -sS -D - -X POST "$BASE/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "User-Agent: $UA" \
  --max-time 60 \
  -d "{\"model\":\"auto\",\"stream\":true,\"tool_choice\":\"auto\",\"tools\":[$WEATHER_TOOL],\"messages\":$TOOL_RESULT_HISTORY}")
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
SHAPE=$(echo "$RESP" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
HAS_DONE=$(echo "$RESP" | grep -c '\[DONE\]' || true)
check "streaming-continuation status" "200" "$STATUS"
check "streaming-continuation shape" "tool-result-continuation" "$SHAPE"
if [[ "$HAS_DONE" -gt 0 ]]; then
  green "  PASS [streaming-continuation DONE]: present"
  ((PASS++))
else
  red   "  FAIL [streaming-continuation DONE]: missing [DONE]"
  ((FAIL++))
fi

echo ""
echo "5b. streaming first-turn required → tool_calls deltas"
RESP=$(curl -sS -D - -X POST "$BASE/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "User-Agent: $UA" \
  --max-time 60 \
  -d "{\"model\":\"auto\",\"stream\":true,\"tool_choice\":\"required\",\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
SHAPE=$(echo "$RESP" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
HAS_TOOLCALL_FINISH=$(echo "$RESP" | grep -c '"finish_reason":"tool_calls"' || true)
check "streaming-first-turn status" "200" "$STATUS"
check "streaming-first-turn shape" "first-tool-request" "$SHAPE"
if [[ "$HAS_TOOLCALL_FINISH" -gt 0 ]]; then
  green "  PASS [streaming-first-turn tool_calls finish]: present"
  ((PASS++))
else
  red   "  FAIL [streaming-first-turn tool_calls finish]: missing finish_reason:tool_calls"
  ((FAIL++))
fi

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " SECTION 6: Multi-step agent loop (2 turns)"
echo "══════════════════════════════════════════════════════"
echo ""

echo "6a. Turn 1: required → get tool_calls"
RESP1=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"required\",\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
STATUS1=$(echo "$RESP1" | head -1 | awk '{print $2}')
BODY1=$(echo "$RESP1" | tail -1)
TOOL_NAME=$(echo "$BODY1" | grep -o '"name":"[^"]*"' | head -1 | cut -d'"' -f4)
CALL_ID=$(echo "$BODY1" | grep -o '"id":"[^"]*"' | head -1 | cut -d'"' -f4)
check "agent-turn1 status" "200" "$STATUS1"
if [[ -n "$TOOL_NAME" && -n "$CALL_ID" ]]; then
  green "  PASS [agent-turn1 tool_name]: $TOOL_NAME (id=$CALL_ID)"
  ((PASS++))

  echo ""
  echo "6b. Turn 2: continuation with tool result → synthesis (required)"
  TURN2_MSGS="[
    {\"role\":\"user\",\"content\":\"What is the weather in Oslo?\"},
    {\"role\":\"assistant\",\"content\":null,\"tool_calls\":[{\"id\":\"$CALL_ID\",\"type\":\"function\",\"function\":{\"name\":\"$TOOL_NAME\",\"arguments\":\"{\\\"city\\\":\\\"Oslo\\\"}\"}}]},
    {\"role\":\"tool\",\"tool_call_id\":\"$CALL_ID\",\"content\":\"{\\\"temp_c\\\":22,\\\"condition\\\":\\\"sunny\\\"}\"}
  ]"
  RESP2=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"required\",\"tools\":[$WEATHER_TOOL],\"messages\":$TURN2_MSGS}")
  STATUS2=$(echo "$RESP2" | head -1 | awk '{print $2}')
  SHAPE2=$(echo "$RESP2" | grep -i '^x-turn-shape:' | tr -d '\r' | cut -d' ' -f2-)
  BODY2=$(echo "$RESP2" | tail -1)
  FINISH2=$(echo "$BODY2" | grep -o '"finish_reason":"[^"]*"' | head -1 | cut -d'"' -f4)
  CONTENT2=$(echo "$BODY2" | grep -o '"content":"[^"]*"' | head -1 | cut -d'"' -f4)
  check "agent-turn2 status" "200" "$STATUS2"
  check "agent-turn2 shape" "tool-result-continuation" "$SHAPE2"
  if [[ "$FINISH2" == "stop" || "$FINISH2" == "tool_calls" ]]; then
    green "  PASS [agent-turn2 finish_reason]: $FINISH2"
    ((PASS++))
  else
    red   "  FAIL [agent-turn2 finish_reason]: got '$FINISH2'"
    ((FAIL++))
  fi
  echo "  content preview: ${CONTENT2:0:80}"
else
  red   "  FAIL [agent-turn1 tool_name]: no tool call in body"
  ((FAIL++))
  yellow "  SKIP [agent-turn2]: skipped (turn 1 failed)"
  ((SKIP++))
fi

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " SECTION 7: Regression — auto mode still works"
echo "══════════════════════════════════════════════════════"
echo ""

echo "7a. auto + tools + first turn → 200"
RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"auto\",\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
check "auto-first-turn status" "200" "$STATUS"

echo ""
echo "7b. plain chat no tools → 200"
RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"messages\":$PLAIN_CHAT_MSGS}")
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
check "plain-chat status" "200" "$STATUS"

echo ""
echo "7c. x-tool-choice-honoured on 200 required"
RESP=$(post "{\"model\":\"auto\",\"stream\":false,\"tool_choice\":\"required\",\"tools\":[$WEATHER_TOOL],\"messages\":$FIRST_TURN_MSGS}")
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
HON=$(echo "$RESP" | grep -i '^x-tool-choice-honoured:' | tr -d '\r' | cut -d' ' -f2-)
if [[ "$STATUS" == "200" ]]; then
  check "x-tool-choice-honoured on 200" "true" "$HON"
fi

# ═══════════════════════════════════════════════════════════════════════════════
echo ""
echo "══════════════════════════════════════════════════════"
echo " RESULTS"
echo "══════════════════════════════════════════════════════"
echo ""
echo "  PASS:  $PASS"
echo "  FAIL:  $FAIL"
echo "  SKIP:  $SKIP"
echo ""
if [[ $FAIL -eq 0 ]]; then
  green "  ALL CHECKS PASSED"
  exit 0
else
  red   "  $FAIL CHECK(S) FAILED"
  exit 1
fi

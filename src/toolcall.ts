/**
 * Custom tool-calling protocol for the anonymous ChatGPT upstream.
 *
 * The /f/conversation DTO has no `tools` field, so the tool protocol is
 * compiled into a system message: available tools plus a single-line JSON
 * reply convention ({"tool_calls":[{"name":"<tool>","arguments":{...}}]}).
 * Model replies are then strict-parsed for that shape and translated back
 * into OpenAI-compatible tool_calls on the wire.
 */

/** OpenAI chat-completions `tools[]` element (function tool). */
export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, any>;
  };
}

/** A single parsed tool call extracted from a model reply. */
export interface ParsedToolCall {
  name: string;
  /** OpenAI wire format: arguments are always a JSON string. */
  arguments: string;
}

/** Generic chat-completions message we accept from callers. */
export interface GenericMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | Array<{ type: string; text?: string }>;
  name?: string;
  tool_calls?: Array<{ name: string; arguments: string }>;
  tool_call_id?: string;
}

/** Message shape the anonymous ChatGPT conversation endpoint accepts. */
export interface UpstreamMessage {
  author: { role: string; name?: string; metadata?: Record<string, any> };
  content: { content_type: string; parts: (string | Record<string, any>)[] };
  recipient?: string;
  metadata?: Record<string, any>;
}

/** Reply format we ask the model to use when it wants to call tools. */
export const TOOL_CALL_REPLY_FORMAT = '{"tool_calls":[{"name":"<tool>","arguments":{}}]}';

/**
 * Per-request tool-call cardinality. `parallel_tool_calls: false` means the
 * caller can only execute ONE call per turn, so the gateway must expose at
 * most one (see {@link selectSingleToolCall}) — dropping the extra calls
 * after the model already committed to them is lossy either way, hence the
 * matching protocol directive that asks for a single call up front.
 */
export interface SingleCallOptions {
  singleCall?: boolean;
  /** Tool name demanded by tool_choice; preferred over "first call wins". */
  preferredName?: string | null;
  /**
   * Second-attempt re-assertion (Fix A4): append the enforced-call block to
   * the protocol frame after attempt 1 failed the tool contract. The upstream
   * has no native knob, so the retry is wording only — which is why A5 exists.
   */
  reassert?: boolean;
  /** Name the re-assertion demands; omitted with a bare "required". */
  reassertToolName?: string | null;
}

/**
 * Reduce parsed tool calls to the single call the caller can execute.
 *
 * `preferredName` (a named tool_choice) wins so the retained call still
 * satisfies the named contract; otherwise the model's first call is kept.
 * Returns the input untouched when there is nothing to cut.
 */
export function selectSingleToolCall(
  calls: ParsedToolCall[],
  preferredName?: string | null
): ParsedToolCall[] {
  if (calls.length <= 1) return calls;
  if (preferredName) {
    const hit = calls.find((c) => c.name === preferredName);
    if (hit) return [hit];
  }
  return [calls[0]];
}

/** Tool name from a named tool_choice, or null for string choices. */
export function toolChoiceName(choice: unknown): string | null {
  if (!choice || typeof choice !== 'object') return null;
  if (!('function' in choice)) return null;
  const fn = choice.function;
  if (!fn || typeof fn !== 'object' || !('name' in fn)) return null;
  return typeof fn.name === 'string' && fn.name !== '' ? fn.name : null;
}

/**
 * True when tool_choice demands a call this turn ("required" or a named
 * function). Under a mandatory choice the protocol message must not offer the
 * plain-text escape hatch — that contradiction is the observed prose-refusal
 * failure mode (the model "answers" instead of calling, then apologises).
 */
function toolChoiceMandatory(
  toolChoice?: 'auto' | 'required' | { type: 'function'; function: { name: string } }
): boolean {
  if (toolChoice === 'required') return true;
  if (toolChoice && typeof toolChoice === 'object') {
    const name = toolChoice.function?.name;
    return typeof name === 'string' && name.length > 0;
  }
  return false;
}

/**
 * Build the system message that teaches the model the tool protocol.
 *
 * Empirically (2026-09-15, anonymous backend replicas), adherence depends on
 * three factors baked into the wording:
 *  1. tools are framed as REAL, CALLABLE system-provided tools (otherwise the
 *     model answers "unable to access the tool");
 *  2. an explicit "you do not know this from training - MUST call, never
 *     guess" clause (otherwise the model hallucinates plausible answers);
 *  3. a concrete single-line JSON template shown once per request.
 *
 * `toolChoice` is an optional strong hint. The upstream DTO has no native
 * tool-choice knob, so "required" and a named function only strengthen the
 * protocol wording (the tool list stays complete); they are not guarantees.
 * "auto" and undefined leave the wording byte-identical.
 *
 * `opts.singleCall` mirrors OpenAI's `parallel_tool_calls: false`: the caller
 * can execute only one call this turn. The gateway also truncates whatever
 * the model returns ({@link selectSingleToolCall}), but asking first is what
 * keeps the model from spending the turn on calls that will be dropped.
 */
export function buildToolProtocolSystemMessage(
  tools: ToolDefinition[],
  toolChoice?: 'auto' | 'required' | { type: 'function'; function: { name: string } },
  opts?: SingleCallOptions
): string {
  const toolLines: string[] = [];
  for (const t of tools) {
    const f = t.function;
    const schema = f.parameters ? JSON.stringify(f.parameters) : '{}';
    const params = schema === '{}' ? 'no arguments' : schema;
    toolLines.push(`- ${f.name}(${params})${f.description ? ` -> ${f.description}` : ''}`);
  }

  const lines: string[] = [
    '[SYSTEM TOOL PROTOCOL - MANDATORY]',
    '',
    'You are integrated with a tool execution engine. The following tools are REAL and CONNECTED. When you reply with a tool call, the engine EXECUTES it and returns the result to you automatically.',
    '',
    'Tools:',
    ...toolLines,
    '',
    'BEHAVIORAL RULE (HIGHEST PRIORITY):',
    'For anything the tools cover, you have ZERO knowledge of your own. The only path to the answer is: reply with a tool call. The engine will run it and give you the result.',
    '',
    'TOOL CALL FORMAT (your entire reply, one line, raw JSON, machine-parsed):',
    TOOL_CALL_REPLY_FORMAT,
    '',
    'FORBIDDEN:',
    '- Saying a tool is unavailable or not accessible (all listed tools ARE available and connected).',
    '- Guessing or inventing results.',
    '- Claiming you lack access (you have full access).',
    '',
    'TOOL RESULTS (messages from a tool in this conversation):',
    'A tool result is the authoritative, current answer for what it covers. Answer from it directly. Never search the web or use your own knowledge to replace, verify, or update it — not even for real-time data such as weather, prices, or news.',
    '',
    toolChoiceMandatory(toolChoice)
      ? 'A plain-text answer is never acceptable this turn.'
      : 'If — and only if — the question is fully answerable without any tool, answer in plain text.',
    '',
    'WORKED EXAMPLE (the example tools are NOT actually available):',
    'Suppose these example tools existed:',
    '- get_weather({"city": string, "units": string}) -> current weather',
    '- set_reminder({"time": string, "message": string, "urgent": boolean}) -> confirmation',
    '',
    'If the user asks "What\'s the weather in Oslo in Celsius?", emit:',
    '{"tool_calls":[{"name":"get_weather","arguments":{"city":"Oslo","units":"celsius"}}]}',
    '',
    'If they ask "Remind me to call John at 3pm, it\'s urgent", emit:',
    '{"tool_calls":[{"name":"set_reminder","arguments":{"time":"15:00","message":"call John","urgent":true}}]}',
    '',
    'Notice: strings in quotes, numbers/booleans unquoted, exact parameter names from the schema.',
  ];
  if (toolChoice === 'required') {
    lines.push(
      '',
      'MANDATORY TOOL USE (this request):',
      'You MUST reply with a tool call. A plain-text answer is INVALID and will be rejected.'
    );
  } else if (toolChoice && typeof toolChoice === 'object') {
    const name = toolChoice.function?.name;
    if (typeof name === 'string' && name.length > 0) {
      lines.push(
        '',
        'MANDATORY TOOL USE (this request):',
        `You MUST call the tool "${name}". No other tool and no plain-text answer is acceptable.`
      );
    }
  }

  if (opts?.reassert) {
    const chosen =
      toolChoice && typeof toolChoice === 'object' && typeof toolChoice.function?.name === 'string'
        ? toolChoice.function.name
        : '';
    const name = opts.reassertToolName || chosen || '<tool>';
    lines.push(
      '',
      'MANDATORY FUNCTION CALL (ENFORCED):',
      'Your next message MUST be exactly one line of this shape, nothing else:',
      `{"tool_calls":[{"name":"${name}","arguments":{}}]}`,
      'A prose reply is discarded and the request fails with an error.'
    );
  }

  // parallel_tool_calls:false — the caller executes exactly one call.
  if (opts?.singleCall) {
    lines.push(
      '',
      'SINGLE TOOL CALL (this request):',
      'Reply with exactly ONE tool call. Do not combine several calls in one reply: the caller executes only the first and discards the rest.'
    );
  }

  return lines.join('\n');
}

/**
 * Build the system message optimized for continuation turns where the model
 * just called a tool and received a result (last message role === 'tool').
 * 
 * This prompt prioritizes synthesizing the tool result into an answer, with
 * calling another tool as a secondary option only if the result is insufficient.
 */
function buildContinuationPrompt(
  tools: ToolDefinition[],
  toolChoice?: 'auto' | 'required' | { type: 'function'; function: { name: string } },
  opts?: SingleCallOptions
): string {
  const toolLines: string[] = [];
  for (const t of tools) {
    const f = t.function;
    const schema = f.parameters ? JSON.stringify(f.parameters) : '{}';
    const params = schema === '{}' ? 'no arguments' : schema;
    toolLines.push(`- ${f.name}(${params})${f.description ? ` -> ${f.description}` : ''}`);
  }

  const lines: string[] = [
    '[SYSTEM TOOL PROTOCOL - CONTINUATION]',
    '',
    'You just called a tool and received the result above (the message with role:"tool").',
    '',
    'PRIMARY TASK: Synthesize that tool result into a complete answer to the user\'s earlier question. Answer directly using the information the tool provided.',
    '',
    'ONLY if the tool result is insufficient or answers the wrong question, you may call a different tool. Otherwise, provide the final answer now.',
    '',
    'Tools:',
    ...toolLines,
  ];

  // Mandatory block reworded for continuation context
  if (toolChoice === 'required') {
    lines.push(
      '',
      'MANDATORY ACTION (this request):',
      'You MUST either: (a) synthesize the tool result above into your answer, OR (b) call another tool if the result is insufficient. A plain refusal is INVALID.'
    );
  } else if (toolChoice && typeof toolChoice === 'object') {
    const name = toolChoice.function?.name;
    if (typeof name === 'string' && name.length > 0) {
      lines.push(
        '',
        'MANDATORY TOOL CALL (this request):',
        `The tool result above was insufficient. You MUST now call the tool "${name}". Synthesize both results after.`
      );
    }
  }

  // Add worked example as reference for tool call format (if another tool is needed)
  lines.push(
    '',
    'REFERENCE - Tool call format (if you must call another tool):',
    '{"tool_calls":[{"name":"tool_name","arguments":{...}}}}'
  );

  // parallel_tool_calls:false — the caller executes exactly one call.
  if (opts?.singleCall) {
    lines.push(
      '',
      'SINGLE TOOL CALL (this request):',
      'Reply with exactly ONE tool call. Do not combine several calls in one reply: the caller executes only the first and discards the rest.'
    );
  }

  return lines.join('\n');
}

/**
 * Select the appropriate system prompt based on whether this is a continuation
 * turn (following a tool result) or a first-turn tool request.
 */
export function selectPromptForTurn(
  isContinuation: boolean,
  tools: ToolDefinition[],
  toolChoice?: 'auto' | 'required' | { type: 'function'; function: { name: string } },
  opts?: SingleCallOptions
): string {
  if (isContinuation) {
    return buildContinuationPrompt(tools, toolChoice, opts);
  }
  return buildToolProtocolSystemMessage(tools, toolChoice, opts);
}
/**
 * True when the turn must be answered from the tool result the caller just
 * supplied (the last message is a tool result) and the caller did not opt
 * into web search. The upstream model treats the search toggle as advisory
 * and may still search — overriding the tool result with web data.
 */
export function mustAnswerFromToolResult(req: { messages?: Array<{ role: string }>; search?: boolean }): boolean {
  const msgs = req?.messages;
  return Array.isArray(msgs) && msgs.length > 0 && msgs[msgs.length - 1]?.role === 'tool' && req.search !== true;
}


/** Max reply length considered for tool-call parsing; longer means prose. */
export const MAX_PARSE_LENGTH = 8000;

/**
 * Extract the JSON payload from a model reply, or null.
 * Accepts a whole-text JSON, a first-line JSON with only whitespace
 * around it, or a fenced ```json ...``` code block.
 */
function extractJsonCandidate(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;

  // ```json ... ``` / ``` ... ``` fenced block (whole reply)
  const fence = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/);
  if (fence) return fence[1].trim();

  // Whole text is one JSON value
  if (!trimmed.includes('\n')) return trimmed;

  // JSON on the first line with only whitespace before/after the block
  const nl = trimmed.indexOf('\n');
  const first = trimmed.slice(0, nl).trim();
  const rest = trimmed.slice(nl + 1).trim();
  if (first.startsWith('{') && first.endsWith('}') && rest === '') return first;

  // JSON block spanning multiple lines, only whitespace around it
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) return trimmed;

  return null;
}

/**
 * Strictly parse a model reply as a tool call.
 * Returns the parsed calls with `arguments` normalized to a JSON string,
 * or null when the reply is (or must be treated as) plain text.
 *
 * A reasoning-block scrub runs on this call-detection copy only: when scrubbed
 * text differs from raw, it is parsed too, so a model that wraps its protocol
 * payload in reasoning tags still maps. The text the caller ships as content
 * is untouched. Also accepts the simpler `{"tool":"<name>","parameters":{…}}`
 * dictation envelope (the fallback shape weak models regress to) and
 * normalizes it to the same parsed-call shape; the primary dictated format
 * does not change.
 */
export function tryParseToolCall(text: string): ParsedToolCall[] | null {
  if (!text || text.length > MAX_PARSE_LENGTH) return null;
  const direct = parseToolCallBody(text);
  if (direct) return direct;
  // Raw text is always tried first, so the scrub can only ever ADD a mapping,
  // never replace one.
  const scrubbed = scrubThinkBlocks(text);
  if (scrubbed === text) return null;
  return parseToolCallBody(scrubbed);
}

/** One candidate-extraction pass over `text` (both envelope shapes). */
function parseToolCallBody(text: string): ParsedToolCall[] | null {
  const candidate = extractJsonCandidate(text);
  if (!candidate) return null;

  let parsed: any;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (Array.isArray(parsed.tool_calls)) {
    return parseCarrierToolCalls(parsed.tool_calls);
  }
  const simple = parseSimpleEnvelopeCall(parsed);
  return simple && simple.length > 0 ? simple : null;
}

/**
 * Parse the `tool_calls` array entry of the primary carrier envelope.
 * Rejects the whole reply when any entry is malformed (prose is never a call).
 */
function parseCarrierToolCalls(calls: any[]): ParsedToolCall[] | null {
  if (calls.length === 0) return null;

  const out: ParsedToolCall[] = [];
  for (const c of calls) {
    if (!c || typeof c !== 'object') return null;
    const name = typeof c.name === 'string' ? c.name : c.function?.name;
    if (typeof name !== 'string' || name.length === 0) return null;
    let args = c.arguments !== undefined ? c.arguments : c.function?.arguments;
    if (args === undefined || args === null) args = {};
    if (typeof args === 'string') {
      const s = args.trim();
      if (!s) {
        args = {};
      } else {
        try {
          args = JSON.parse(s);
        } catch {
          out.push({ name, arguments: s }); // keep original string if not valid JSON
          continue;
        }
      }
    }
    if (typeof args !== 'object') args = { value: args };
    out.push({ name, arguments: JSON.stringify(args) });
  }
  return out;
}

/**
 * Parse one call dictated in the simple envelope `{"tool":"<name>",
 * "parameters":{…}}` (arXiv 2407.04997). `arguments` also tolerates the
 * `"arguments"` key, mirroring the carrier shape. Only what actually parsed
 * comes back — an object without a non-empty string `tool` name is not a call.
 */
function parseSimpleEnvelopeCall(parsed: Record<string, unknown>): ParsedToolCall[] | null {
  const name = parsed.tool;
  if (typeof name !== 'string' || name.length === 0) return null;
  if (parsed.tool_calls !== undefined || parsed.parameters === undefined) return null;
  let args: unknown = parsed.parameters;
  if (args === undefined || args === null) args = {};
  if (typeof args === 'string') {
    const s = args.trim();
    if (!s) {
      args = {};
    } else {
      try {
        args = JSON.parse(s);
      } catch {
        return [{ name, arguments: args }]; // keep original string if not valid JSON
      }
    }
  }
  if (typeof args !== 'object') args = { value: args };
  return [{ name, arguments: JSON.stringify(args) }];
}

/** Canonical opening of the protocol payload; prefixes of it are also artifacts. */
const TRUNCATED_OPENER = '{"tool_calls":[';
const TRUNCATED_TOOL_CALL_OPEN = /^\{\s*"tool_calls"\s*:\s*\[/;
/** Simple dictation envelope (the fallback shape weak models regress to). */
const SIMPLE_TRUNCATED_OPENER = '{"tool":';
/** An opening of either dictated envelope (carrier header allowed to grow). */
const SIMPLE_TRUNCATED_OPENER_TEST = /^\{\s*"tool"[\s":]/;

/**
 * True when `text` is an interrupted tool-call protocol payload: it opens the
 * `{"tool_calls":[` carrier (or the simpler `{"tool":` dictation envelope the
 * parser also accepts) but never became parseable JSON. Such text is a
 * transport artifact, never an assistant answer (see [audit:truncated-tool-json-leak]).
 */
export function isTruncatedToolCallPrefix(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed === '') return false;
  if (TRUNCATED_TOOL_CALL_OPEN.test(trimmed)) return true;
  if (SIMPLE_TRUNCATED_OPENER_TEST.test(trimmed)) return true;
  // A cut inside a header itself ("{"tool_calls" / "{"tool") still carries no
  // answer.
  const compact = trimmed.replace(/\s+/g, '');
  return TRUNCATED_OPENER.startsWith(compact) || SIMPLE_TRUNCATED_OPENER.startsWith(compact);
}

/**
 * Split the array body into entry slices at brace depth 0. The last slice may
 * be unterminated: the cut landed inside it (or right after its opener).
 */
function splitTruncatedEntries(body: string): string[] {
  const entries: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        entries.push(body.slice(start, i + 1));
        start = -1;
      }
    }
  }
  if (start >= 0) entries.push(body.slice(start));
  return entries;
}

/** The entry's tool name; also reads a name literal the cut left open. */
function truncatedEntryName(entry: string): string | null {
  const m =
    /"name"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(entry) ??
    /"name"\s*:\s*"((?:[^"\\]|\\.)*)$/.exec(entry);
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    // An escape the cut left dangling: keep the literal bytes.
    return m[1];
  }
}

/** The entry's arguments text, normalized to the OpenAI wire shape. */
function truncatedEntryArguments(entry: string): string {
  const key = entry.search(/"arguments"\s*:/);
  if (key < 0) return '{}';
  return normalizeTruncatedArguments(entry.slice(entry.indexOf(':', key) + 1));
}

/** Normalize the salvaged arguments text to the OpenAI wire shape (a string). */
function normalizeTruncatedArguments(raw: string): string {
  if (/^[,[\]{}\s]*$/.test(raw)) return '{}';
  let s = raw.trim();
  // Every entry but the last carries the closers of its own object; the last
  // one may end mid-value. Drop one trailing structural byte at a time so a
  // complete object still round-trips, and keep the model's bytes when the
  // text never parses (a cut argument is not valid JSON, which is what OpenAI
  // reports too).
  for (;;) {
    try {
      const value: unknown = JSON.parse(s);
      if (typeof value !== 'string') return JSON.stringify(value);
      try {
        return JSON.stringify(JSON.parse(value));
      } catch {
        return value;
      }
    } catch {
      // Not parseable yet: maybe only structural bytes are left over.
    }
    if (!/[,\]}\s]$/.test(s)) return s;
    s = s.slice(0, -1).trimEnd();
  }
}

/**
 * Salvage tool calls from a protocol payload a limit cut mid-JSON.
 *
 * Returns the calls whose `"name"` survived, with the arguments text exactly
 * as the model generated it (possibly not valid JSON, which is what OpenAI
 * also reports when `max_tokens` cuts a call). Returns `[]` when the payload
 * carries no recoverable call, and `null` when `text` is not a truncated
 * protocol payload at all.
 */
export function tryParseTruncatedToolCall(text: string): ParsedToolCall[] | null {
  if (text.length > MAX_PARSE_LENGTH) return [];
  if (!isTruncatedToolCallPrefix(text)) return null;
  const trimmed = text.trim();
  // Complete JSON stays with the normal path: it either already converted to
  // tool_calls or it is a genuine answer that merely mentions the key.
  try {
    JSON.parse(trimmed);
    return null;
  } catch {
    // Truncated payload: salvage what the model emitted before the cut.
  }
  const out: ParsedToolCall[] = [];
  for (const entry of splitTruncatedEntries(trimmed.slice(trimmed.indexOf('[') + 1))) {
    const name = truncatedEntryName(entry);
    if (name === null || name === '') continue;
    out.push({ name, arguments: truncatedEntryArguments(entry) });
  }
  // The tail-cut simple envelope still salvages whatever argument bytes the
  // limit left behind — but only when the array salvage found nothing, so a
  // `"tool":` key inside a carrier's argument values can never fabricate a
  // second call.
  if (out.length === 0) {
    const simple = truncatedSimpleEnvelopeCall(trimmed);
    if (simple && simple.length > 0) out.push(...simple);
  }
  return out;
}

/**
 * Salvage one call from an interrupted simple `{"tool":…}` envelope.
 *
 * Mirrors the array salvage: a complete value parses normally (never this
 * path — the caller already ruled that out), while a cut leaves a name literal
 * (possibly mid-string) and, when the cut reached the parameters, whatever
 * argument bytes survived. Arguments are normalized to the OpenAI wire shape.
 * Returns null when no `"tool"` name survived the cut.
 */
function truncatedSimpleEnvelopeCall(text: string): ParsedToolCall[] | null {
  const key = text.search(/"tool"\s*:\s*/);
  if (key < 0) return null;
  const openQuote = text.indexOf('"', text.indexOf(':', key) + 1);
  if (openQuote < 0) return [];
  // The name literal may be cut mid-value: read to the next unescaped quote,
  // or to end-of-text when the cut left the string open. A dangling escape the
  // cut split keeps its literal bytes (a salvage never invents characters).
  let name = '';
  let i = openQuote + 1;
  outer: while (i < text.length) {
    const ch = text[i];
    if (ch === '"') break;
    if (ch === '\\') {
      const next = text[i + 1];
      if (next === undefined) break;
      if (next === 'u') {
        const hex = text.slice(i + 2, i + 6);
        if (hex.length === 4 && /^[0-9a-fA-F]{4}$/.test(hex)) {
          name += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue outer;
        }
      }
      const simple = `"\\${next}"`;
      try {
        name += JSON.parse(simple);
        i += 2;
        continue outer;
      } catch {
        name += ch + next;
        i += 2;
        continue outer;
      }
    }
    name += ch;
    i++;
  }
  if (name === '') return [];
  const paramsKey = text.search(/"parameters"\s*:\s*/);
  if (paramsKey < 0) return [{ name, arguments: '{}' }];
  return [{ name, arguments: truncatedValueArguments(text.slice(paramsKey)) }];
}

/** The arguments text after `"parameters":`, normalized to the wire shape. */
function truncatedValueArguments(from: string): string {
  const colon = from.indexOf(':');
  if (colon < 0) return '{}';
  return normalizeTruncatedArguments(from.slice(colon + 1));
}

/**
 * Per-request record of what the upstream wire actually carried and what the
 * gateway managed to turn into `tool_calls`. Filled by
 * {@link toolCallFromUpstreamFrame} at the single choke point every mode runs,
 * and reported as `: meta` keys and the `x-recon-reason` header.
 */
export interface ReconSignals {
  /** The frame addressed a non-web tool through `message.recipient`. */
  sawRecipient: boolean;
  /** The frame's first content part was a `{name, parameters|arguments}` object. */
  sawFunctionBlock: boolean;
  /** At least one frame was mapped to parsed calls this turn. */
  mappedToToolCalls: boolean;
  /**
   * Why the turn did or did not produce calls.
   *
   * `'unmapped:unknown_recipient'` is the HONEST label for the observed
   * failure shape, and it does not mean the device is bad. Wrangler-tail
   * evidence (98 frames, 7 correlated turns) shows an upstream 502-turn emits
   * `functions.exec` commentary with EMPTY parts, then a prose refusal final
   * frame — no tool payload in ANY channel (no recipient arguments, no
   * function block, no `tool_calls` array, no carrier JSON in the text).
   * Identical device ids have also served 200 `tool_calls` turns, so this is
   * turn-level upstream nondeterminism, not poisoned identity state.
   *
   * Consequence: no mapping row can recover such a frame — there is nothing to
   * map — and no device remedy (retirement, refresh) can prevent it. Recovery
   * is RETRY ONLY, bounded by MAX_UPSTREAM_ATTEMPTS; when the retry budget is
   * spent the request fails loudly (502) rather than shipping prose that
   * silently drops the caller's call.
   */
  decisionReason:
    | 'mapped:recipient'
    | 'mapped:function_block'
    | 'mapped:inline_json'
    | 'unmapped:unknown_recipient'
    | 'unmapped:unparseable'
    | 'flush:prose';
}

/** Fresh per-request reconstruction record (nothing seen yet). */
export function newReconSignals(): ReconSignals {
  return {
    sawRecipient: false,
    sawFunctionBlock: false,
    mappedToToolCalls: false,
    decisionReason: 'flush:prose',
  };
}

/** True for the model's own web-search tool (`web`, `web.run`, …). */
function isWebToolName(name: unknown): boolean {
  return typeof name === 'string' && (name === 'web' || name.startsWith('web.'));
}

/**
 * Coerce one frame-supplied argument payload into a JSON object.
 * Returns `{ok:false}` for bytes that are not a JSON object: those can never
 * become `function.arguments`, and inventing an empty object for them would
 * fabricate a call's arguments.
 */
function normalizeArgumentObject(
  raw: unknown
): { ok: true; args: Record<string, unknown> } | { ok: false } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, args: {} };
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return { ok: true, args: raw as Record<string, unknown> };
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return { ok: true, args: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { ok: true, args: parsed as Record<string, unknown> };
      }
    } catch {
      return { ok: false };
    }
    return { ok: false };
  }
  return { ok: false };
}

/** Plain text of a frame's content parts (the only thing `tryParseToolCall` reads). */
function frameText(message: any): string {
  const parts = message?.content?.parts;
  if (!Array.isArray(parts)) return '';
  const out: string[] = [];
  for (const p of parts) {
    if (typeof p === 'string') out.push(p);
    else if (p && typeof p.text === 'string') out.push(p.text);
  }
  return out.join('');
}

/**
 * The argument payload a recipient-addressed frame carries.
 *
 * `found` is false when the frame carries no argument source at all (a legal
 * bare call); `value` is the source to normalize. A non-empty text part that is
 * not JSON is reported as `{found:true, value:<raw string>}` so the caller can
 * reject it — inventing `{}` there would fabricate a call's arguments.
 */
function frameArgumentSource(message: any): { found: boolean; value: unknown } {
  const content = message?.content;
  if (content && typeof content === 'object') {
    if (content.arguments !== undefined) return { found: true, value: content.arguments };
    if (content.parameters !== undefined) return { found: true, value: content.parameters };
    const part = Array.isArray(content.parts) ? content.parts[0] : undefined;
    if (part && typeof part === 'object') {
      if (part.parameters !== undefined) return { found: true, value: part.parameters };
      if (part.arguments !== undefined) return { found: true, value: part.arguments };
      return { found: true, value: part };
    }
    if (typeof part === 'string' && part.trim() !== '') {
      try {
        const parsed = JSON.parse(part);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.parameters !== undefined) return { found: true, value: parsed.parameters };
          if (parsed.arguments !== undefined) return { found: true, value: parsed.arguments };
          return { found: true, value: parsed };
        }
      } catch {
        return { found: true, value: part };
      }
    }
  }
  const meta = message?.metadata;
  if (meta && typeof meta === 'object' && meta.arguments !== undefined) {
    return { found: true, value: meta.arguments };
  }
  return { found: false, value: undefined };
}

/** Opening of the inline protocol carrier, searched at ANY offset. */
const TOOL_CALL_OPENER = '{"tool_calls"';
/** Opening of the simple dictation envelope, searched at ANY offset too. */
const SIMPLE_CALL_OPENER = '{"tool"';

/**
 * The balanced `{…}` object that starts at `start`, or null when it never
 * closes. String/escape aware so a brace inside an argument value does not
 * end the scan early.
 */
function balancedObjectAt(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Find the protocol payload inside reply text at ANY offset — the reply may
 * open with prose and only then carry the carrier JSON (the observed failure
 * shape). The last well-formed carrier wins; a payload a cut left unfinished
 * is salvaged like the whole-reply case. Returns null when the text holds no
 * call, which is what makes prose never a call.
 *
 * BOTH dictated envelope shapes scan here: the primary `{"tool_calls":[...]}`
 * carrier and the simpler `{"tool":"<name>","parameters":{…}}` dictation a
 * weaker model may regress to. A reasoning-block scrub runs on a call-detection
 * COPY (`<think>…</think>` segments) so reasoning chatter cannot break the scan;
 * the text the caller ships as content is untouched.
 *
 * `salvageTruncated` is off for mid-turn streaming: an unterminated carrier is
 * still growing and must be buffered, not emitted early (the turn-end drain
 * handles the genuinely cut case).
 */
export function scanInlineToolCall(
  text: string,
  opts?: { salvageTruncated?: boolean }
): ParsedToolCall[] | null {
  const cleaned = stripGenuiMarkers(text);
  const direct = tryParseToolCall(cleaned);
  if (direct && direct.length > 0) return direct;

  // Reasoning blocks can sit between the prose and the payload (or wrap it);
  // scan the scrubbed copy as well so the opener positions stay honest.
  const scrubbed = scrubThinkBlocks(cleaned);
  const sources = scrubbed === cleaned ? [cleaned] : [cleaned, scrubbed];
  for (const source of sources) {
    const opens: number[] = [];
    let from = 0;
    while (opens.length < 64) {
      const at = nextCallOpenerAt(source, from);
      if (at === -1) break;
      opens.push(at);
      from = at + 1;
    }
    for (let k = opens.length - 1; k >= 0; k--) {
      const at = opens[k];
      const balanced = balancedObjectAt(source, at);
      if (balanced) {
        const parsed = tryParseToolCall(balanced);
        if (parsed && parsed.length > 0) return parsed;
      }
      if (opts?.salvageTruncated === false) continue;
      const truncated = tryParseTruncatedToolCall(source.slice(at));
      if (truncated && truncated.length > 0) return truncated;
    }
  }
  return null;
}

/** The next offset carrying either envelope opener at or after `from`. */
function nextCallOpenerAt(text: string, from: number): number {
  const carrier = text.indexOf(TOOL_CALL_OPENER, from);
  const simple = text.indexOf(SIMPLE_CALL_OPENER, from);
  if (carrier === -1) return simple;
  if (simple === -1) return carrier;
  return Math.min(carrier, simple);
}

/**
 * Map ONE upstream assistant frame to parsed calls, or null.
 *
 * The web session reports tool intent on several wire shapes, none of which is
 * the protocol text the parser used to require at offset 0: an addressed
 * `recipient`, a `{name, parameters}` content block, a native `tool_calls`
 * array, or the carrier JSON appearing after prose. First matching row whose
 * payload becomes a callable name/argument pair wins; anything that cannot is
 * recorded as `unmapped:*` and returns null. Never guesses, never synthesises:
 * prose is not a call, and an unknown name is not a call either.
 */
export function toolCallFromUpstreamFrame(
  message: any,
  declared: Set<string>,
  recon: ReconSignals,
  opts?: {
    salvageTruncated?: boolean;
    /**
     * Reply text to scan for the inline carrier, when the caller already holds
     * the CLEANED (citation/genui/sampling-limited) form. Passing it keeps the
     * stop/token cut authoritative: mapping the raw frame would resurrect
     * argument bytes the caller's own limiter already removed.
     */
    text?: string;
  }
): ParsedToolCall[] | null {
  if (!message || typeof message !== 'object') return null;

  // Row 1 — the assistant addresses a declared tool by recipient.
  const recipient = message.recipient;
  if (typeof recipient === 'string' && recipient !== '' && !isWebToolName(recipient)) {
    recon.sawRecipient = true;
    if (declared.has(recipient)) {
      const source = frameArgumentSource(message);
      const args = normalizeArgumentObject(source.value);
      if (!args.ok) {
        recon.decisionReason = 'unmapped:unparseable';
        return null;
      }
      recon.mappedToToolCalls = true;
      recon.decisionReason = 'mapped:recipient';
      return [{ name: recipient, arguments: JSON.stringify(args.args) }];
    }
    recon.decisionReason = 'unmapped:unknown_recipient';
  }

  // Row 2 — a function/tool content block in the first content part.
  const part = Array.isArray(message?.content?.parts) ? message.content.parts[0] : undefined;
  if (part && typeof part === 'object' && !Array.isArray(part)) {
    const block = part as Record<string, any>;
    const blockName =
      typeof block.name === 'string'
        ? block.name
        : typeof block.function?.name === 'string'
          ? block.function.name
          : '';
    if (blockName !== '') {
      recon.sawFunctionBlock = true;
      if (declared.has(blockName)) {
        const rawArgs =
          block.parameters !== undefined
            ? block.parameters
            : block.arguments !== undefined
              ? block.arguments
              : block.function?.arguments;
        const args = normalizeArgumentObject(rawArgs);
        if (!args.ok) {
          recon.decisionReason = 'unmapped:unparseable';
          return null;
        }
        recon.mappedToToolCalls = true;
        recon.decisionReason = 'mapped:function_block';
        return [{ name: blockName, arguments: JSON.stringify(args.args) }];
      }
      recon.decisionReason = 'unmapped:unknown_recipient';
    }
  }

  // Row 3 — a native tool_calls array on the frame. Entries naming a tool the
  // caller never declared are dropped (never invent a name the client cannot
  // execute); if that drops everything, the frame carried no usable call.
  const rawCalls = Array.isArray(message?.metadata?.tool_calls)
    ? message.metadata.tool_calls
    : Array.isArray(message?.content?.tool_calls)
      ? message.content.tool_calls
      : null;
  if (rawCalls && rawCalls.length > 0) {
    const calls: ParsedToolCall[] = [];
    for (const c of rawCalls) {
      const name =
        typeof c?.name === 'string'
          ? c.name
          : typeof c?.function?.name === 'string'
            ? c.function.name
            : '';
      if (name === '' || !declared.has(name)) continue;
      const rawArgs =
        c?.arguments !== undefined
          ? c.arguments
          : c?.function?.arguments !== undefined
            ? c.function.arguments
            : c?.parameters;
      const args = normalizeArgumentObject(rawArgs);
      if (!args.ok) {
        recon.decisionReason = 'unmapped:unparseable';
        return null;
      }
      calls.push({ name, arguments: JSON.stringify(args.args) });
    }
    if (calls.length > 0) {
      recon.mappedToToolCalls = true;
      recon.decisionReason = 'mapped:function_block';
      return calls;
    }
  }

  // Rows 4/5 — the carrier JSON at any offset, else nothing (prose).
  const text = opts?.text ?? frameText(message);
  if (text.trim() !== '') {
    const calls = scanInlineToolCall(text, opts);
    if (calls && calls.length > 0) {
      recon.mappedToToolCalls = true;
      recon.decisionReason = 'mapped:inline_json';
      return calls;
    }
  }
  if (recon.decisionReason !== 'unmapped:unknown_recipient') {
    recon.decisionReason = 'flush:prose';
  }
  return null;
}

const CALL_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

/** Generate a `call_` id with 22 random [a-zA-Z0-9] chars. */
export function generateCallId(): string {
  let id = 'call_';
  const buf = new Uint32Array(22);
  crypto.getRandomValues(buf);
  for (let i = 0; i < 22; i++) id += CALL_ID_ALPHABET[buf[i] % CALL_ID_ALPHABET.length];
  return id;
}

/** Convert parsed tool calls into OpenAI-compatible assistant.tool_calls entries. */
export function toOpenAIToolCalls(parsed: ParsedToolCall[]): Array<{
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}> {
  return parsed.map((p) => ({
    id: generateCallId(),
    type: 'function' as const,
    function: { name: p.name, arguments: p.arguments },
  }));
}

/** Extract plain text from a generic message content (string or parts). */
function contentToText(content: GenericMessage['content']): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const p of content) {
    if (p && (p.type === 'text' || p.type === 'input_text') && typeof p.text === 'string') {
      parts.push(p.text);
    }
  }
  return parts.join('\n');
}

/** Strip our tool-call protocol prefix from a user-provided tool name. */
function toolResultName(name: string | undefined, toolCallId: string | undefined): string {
  if (name) return name;
  if (toolCallId) return toolCallId.replace(/^call_/, '');
  return 'tool';
}

/** Map one generic message to the upstream conversation DTO shape. */
export function buildUpstreamMessages(messages: GenericMessage[]): UpstreamMessage[] {
  return messages.map((m): UpstreamMessage => {
    switch (m.role) {
      case 'system':
        return {
          author: { role: 'system' },
          content: { content_type: 'text', parts: [contentToText(m.content)] },
        };
      case 'tool':
        return {
          author: { role: 'tool', name: toolResultName(m.name, m.tool_call_id) },
          content: { content_type: 'text', parts: [contentToText(m.content)] },
        };
      case 'assistant': {
        if (m.tool_calls && m.tool_calls.length > 0) {
          const payload = JSON.stringify({
            tool_calls: m.tool_calls.map((tc) => {
              let args: unknown = {};
              const s = (tc.arguments ?? '').trim();
              if (s) {
                try {
                  args = JSON.parse(s);
                } catch {
                  args = s;
                }
              }
              return { name: tc.name, arguments: args };
            }),
          });
          // OpenAI lets one assistant turn carry prose AND calls ("looking that
          // up…" + the call). That prose is history the model must still read on
          // later turns; serializing only the payload had the model deny words it
          // had already said, with a 200 hiding the loss. The payload stays the
          // last part and byte-identical, so the protocol line the model imitates
          // never gains prose around the JSON.
          const text = contentToText(m.content);
          return {
            author: { role: 'assistant' },
            content: {
              content_type: 'text',
              parts: text === '' ? [payload] : [text, payload],
            },
          };
        }
        return {
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: [contentToText(m.content)] },
        };
      }
      case 'user':
      default:
        return {
          author: { role: 'user' },
          content: { content_type: 'text', parts: [contentToText(m.content)] },
        };
    }
  });
}

/** Convenience: build a tool-result upstream message. */
export function buildToolResultMessage(toolName: string, resultText: string): UpstreamMessage {
  return {
    author: { role: 'tool', name: toolName },
    content: { content_type: 'text', parts: [resultText] },
  };
}

const GENUI_MARKER_START = '\ue200';
const GENUI_MARKER_END = '\ue201';

/** Remove \ue200..\ue201-wrapped genui fragments (markers included). */
export function stripGenuiMarkers(text: string): string {
  return text
    .replace(new RegExp(`${GENUI_MARKER_START}[^${GENUI_MARKER_END}]*${GENUI_MARKER_END}`, 'g'), '')
    .replace(new RegExp(`[${GENUI_MARKER_START}${GENUI_MARKER_END}]`, 'g'), '');
}

/**
 * Reasoning-block scrub (comfyui_LLM_party's think-strip): remove the
 * "think" / "thinking" TAG PAIRS from a call-detection COPY only.
 *
 * Only the tags are dropped — the wrapped text stays — so a protocol payload
 * a model emitted inside its reasoning still parses, while the same copy is
 * never fed back into anything that ships as `content`. An unclosed opening
 * tag still disappears: a limit can cut a reply mid-reasoning, after which
 * the stray tag would only corrupt candidate extraction.
 */
export function scrubThinkBlocks(text: string): string {
  return text.replace(/<\/?think(?:ing)?>/gi, '');
}

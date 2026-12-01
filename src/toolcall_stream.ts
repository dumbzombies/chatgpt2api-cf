import {
  isTruncatedToolCallPrefix,
  MAX_PARSE_LENGTH,
  scanInlineToolCall,
  selectSingleToolCall,
  tryParseTruncatedToolCall,
  type ParsedToolCall,
} from './toolcall';

/**
 * Streaming tool-call detection for the OpenAI-compatible gateway.
 *
 * Strategy = bounded-delay判定. The gateway feeds every cumulative upstream
 * snapshot (full text so far, not increments). The detector buffers while the
 * text could still resolve into the single-line tool-call JSON convention and
 * flushes as soon as it is provably a plain reply.
 */

// Must match the non-stream parser's own limit: a reply the parser accepts as a
// tool call (up to MAX_PARSE_LENGTH) must be held here until it resolves too.
// A smaller window flushed large calls as plain content (see
// [audit:stream-large-toolcall-flushed]).
export const DEFAULT_MAX_TOOLCALL_BUFFER = MAX_PARSE_LENGTH;

export interface DetectorDecision {
  decision: 'buffer' | 'flush' | 'emit_tool_calls';
  toolCalls?: ParsedToolCall[];
  text?: string;
}

/** The protocol carrier opening, searched in the not-yet-released tail. */
const INLINE_TOOL_CALL_OPENER = '{"tool_calls":[';
/** The simple dictation envelope opening the parser also accepts. */
const INLINE_SIMPLE_CALL_OPENER = '{"tool":';
/** Both envelope openers the text scan must hold and resolve. */
const TOOL_CALL_OPENERS = [INLINE_TOOL_CALL_OPENER, INLINE_SIMPLE_CALL_OPENER];

/** True when `text` carries either envelope opener anywhere. */
function includesToolCallOpener(text: string): boolean {
  return TOOL_CALL_OPENERS.some((opener) => text.includes(opener));
}

/**
 * True when the text ENDS on a prefix of either opener: the carrier may still
 * complete on the next snapshot, so those tail bytes must be held rather than
 * flushed as prose. Works for both shapes because each opener is itself a
 * prefix-check target.
 */
function holdsPartialOpener(tail: string): boolean {
  return TOOL_CALL_OPENERS.some((opener) => opener.startsWith(tail.slice(-opener.length)));
}

export class ToolCallStreamDetector {
  private readonly maxBuffer: number;
  private emitted = false;
  /**
   * How many leading bytes of the accumulated text have already been released
   * to the client as content. Re-arming from here (instead of latching a
   * one-way `flushed` flag) is what lets a reply that OPENS with prose and only
   * later carries the carrier JSON still resolve into tool calls: the observed
   * upstream failure shape was prose first, payload second, and one prose byte
   * used to disable detection for the whole turn.
   */
  private contentFlushedAt = 0;
  /** Latest accumulated text, kept so finalize() can release a stuck buffer. */
  private lastText = '';

  constructor(options?: { maxBuffer?: number }) {
    const mb = options?.maxBuffer;
    this.maxBuffer =
      typeof mb === 'number' && Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_MAX_TOOLCALL_BUFFER;
  }

  /**
   * Record that the caller released the first `length` bytes as content (the
   * state machine slices its own deltas, so it is the authority on how much
   * has shipped; the detector only needs the offset to re-arm from).
   */
  markReleased(length: number): void {
    if (length > this.contentFlushedAt) this.contentFlushedAt = length;
  }

  /** Stop producing decisions: the turn resolved outside the text scan. */
  markEmitted(): void {
    this.emitted = true;
  }

  feed(accumulatedText: string): DetectorDecision {
    this.lastText = accumulatedText;

    if (this.emitted) {
      return { decision: 'flush', text: '' };
    }

    const raw = accumulatedText;
    const trimmed = raw.trim();

    // Empty / whitespace-only: keep buffering (nothing decidable yet).
    if (trimmed.length === 0) {
      return { decision: 'buffer' };
    }

    // A partial carrier opening at the very end may still complete on the next
    // snapshot, so it must be held rather than flushed as prose.
    if (raw.length <= this.contentFlushedAt) {
      return { decision: 'flush', text: '' };
    }
    const tail = raw.slice(this.contentFlushedAt);
    const partialOpener = holdsPartialOpener(tail);

    // Nothing released yet: the reply may still BE the protocol payload.
    if (this.contentFlushedAt === 0) {
      const opensWithJson = trimmed[0] === '{' || trimmed.startsWith('```json');
      if (!opensWithJson && !includesToolCallOpener(raw)) {
        this.contentFlushedAt = raw.length;
        return { decision: 'flush', text: raw };
      }
      // Oversize: beyond what the parser would ever accept, so it cannot
      // resolve into a tool call — flush as plain text.
      if (raw.length > this.maxBuffer) {
        this.contentFlushedAt = raw.length;
        return { decision: 'flush', text: raw };
      }
      const parsed = scanInlineToolCall(raw, { salvageTruncated: false });
      if (parsed && parsed.length > 0) {
        this.emitted = true;
        return { decision: 'emit_tool_calls', toolCalls: parsed };
      }
      return { decision: 'buffer' };
    }

    // Re-arm: prose was already released, so only a carrier that appears after
    // the released prefix can still resolve. Snapshots are cumulative, so the
    // tail is everything not yet shipped.
    if (raw.length - this.contentFlushedAt > this.maxBuffer) {
      this.contentFlushedAt = raw.length;
      return { decision: 'flush', text: tail };
    }
    if (!includesToolCallOpener(tail) && !partialOpener) {
      return { decision: 'flush', text: '' };
    }
    const fromTail = scanInlineToolCall(tail, { salvageTruncated: false });
    if (fromTail && fromTail.length > 0) {
      this.emitted = true;
      return { decision: 'emit_tool_calls', toolCalls: fromTail };
    }
    // Incomplete carrier in the tail: hold it until the next snapshot.
    return { decision: 'buffer' };
  }

  /**
   * Terminal decision once no more snapshots can arrive.
   *
   * `feed` may only ever answer "buffer" for text it cannot resolve: a plain
   * JSON reply that is not the tool-call convention ("{"answer": 42}") parses
   * to null forever, and nothing else triggers a decision before the turn
   * ends. Buffering is a withholding optimization for content that MIGHT turn
   * into a tool call — it must never outlive the turn, or the whole reply is
   * dropped from a 200 response. So the held text is released as content.
   */
  finalize(): DetectorDecision {
    if (this.emitted) {
      return { decision: 'flush', text: '' };
    }
    const tail = this.lastText.slice(this.contentFlushedAt);
    this.contentFlushedAt = this.lastText.length;
    return { decision: 'flush', text: tail };
  }
}


export interface StreamEmit {
  delta?: Record<string, any>;
  finish_reason?: 'stop' | 'length' | 'tool_calls' | null;
}

/** Random [a-zA-Z0-9] string of length n via crypto (Workers-safe). */
function randToken(n: number): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = new Uint8Array(n);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let out = '';
  for (let i = 0; i < n; i++) out += chars[bytes[i] % chars.length];
  return out;
}

function newCallId(): string {
  return 'call_' + randToken(22);
}

/**
 * Full integration state machine for the gateway StreamProcessor. Feed each
 * cumulative upstream snapshot; receive ready-to-send OpenAI chunks.
 */
export class ToolCallStreamState {
  public emittedToolCalls = false;
  public flushing = false;
  public lastEmittedLen = 0;
  /** True once held protocol bytes were dropped instead of shipped as content. */
  public suppressedProtocol = false;
  /** True once calls were salvaged from a payload a cut left unfinished. */
  public truncatedSalvage = false;
  private detector: ToolCallStreamDetector;
  /** Latest cumulative snapshot, so finalize() can release what feed() held. */
  private lastAccumulated = '';
  private readonly singleCall: boolean;
  private readonly preferredName: string | null;

  constructor(options?: { maxBuffer?: number; singleCall?: boolean; preferredName?: string | null; isContinuationTurn?: boolean }) {
    const baseBuffer = options?.isContinuationTurn ? 256 : undefined;
    this.detector = new ToolCallStreamDetector({ maxBuffer: options?.maxBuffer ?? baseBuffer });
    this.singleCall = options?.singleCall === true;
    this.preferredName = options?.preferredName ?? null;
  }

  feed(accumulated: string): StreamEmit[] {
    this.lastAccumulated = accumulated;
    this.detector.markReleased(this.lastEmittedLen);
    // Tool calls already resolved for this turn (by the text scan or by a
    // mapped upstream frame): later snapshots cannot un-resolve them.
    if (this.emittedToolCalls) return [];
    const decision = this.detector.feed(accumulated);

    if (decision.decision === 'buffer') {
      return [];
    }

    if (decision.decision === 'flush') {
      return this.emitContent(accumulated);
    }

    // emit_tool_calls
    return this.toolCallEmits(decision.toolCalls ?? []);
  }

  /**
   * Adopt calls mapped from an upstream frame (recipient / function block /
   * native array) instead of from the reply text. `atLen` is the length of the
   * text already handled, so the carrier the frame rendered is never replayed
   * as content afterwards.
   */
  adopt(parsed: ParsedToolCall[], atLen: number): StreamEmit[] {
    this.lastEmittedLen = Math.max(this.lastEmittedLen, atLen);
    this.detector.markReleased(this.lastEmittedLen);
    this.detector.markEmitted();
    return this.toolCallEmits(parsed);
  }

  /** Turn parsed calls into indexed tool_calls deltas (single-call aware). */
  private toolCallEmits(parsed: ParsedToolCall[]): StreamEmit[] {
    this.emittedToolCalls = parsed.length > 0;
    this.flushing = true;
    const out: StreamEmit[] = [];
    // The accumulated text IS the tool-call JSON — never leak it as content.
    // (Any stray leading prose would have triggered 'flush' earlier.)
    // parallel_tool_calls:false keeps one call; indexes restart at 0 so the
    // client sees a single, contiguous call rather than a gap.
    const calls = this.singleCall ? selectSingleToolCall(parsed, this.preferredName) : parsed;
    calls.forEach((c, i) => {
      out.push({
        delta: {
          tool_calls: [
            {
              index: i,
              id: newCallId(),
              type: 'function',
              function: { name: c.name, arguments: c.arguments },
            },
          ],
        },
      });
    });
    return out;
  }

  /**
   * Decide what `feed` still holds once no later snapshot can resolve it: the
   * turn ended (a limit fired, or upstream closed the stream) while the text
   * could still have become a tool call. Recoverable calls become tool_calls
   * deltas, an unrecoverable protocol prefix is dropped (it is the gateway's
   * own carrier, not an answer — see [audit:truncated-tool-json-leak]), and a
   * held plain JSON answer is content the turn merely cut short.
   */
  releaseHeld(accumulated: string): StreamEmit[] {
    if (this.emittedToolCalls || this.flushing) return [];
    this.flushing = true;
    const held = accumulated.slice(this.lastEmittedLen);
    this.lastEmittedLen = accumulated.length;
    if (isTruncatedToolCallPrefix(held)) {
      const calls = tryParseTruncatedToolCall(held) ?? [];
      if (calls.length > 0) {
        this.truncatedSalvage = true;
        return this.toolCallEmits(calls);
      }
      this.suppressedProtocol = true;
      return [];
    }
    return held ? [{ delta: { content: held } }] : [];
  }

  /**
   * Terminal drain for the turn. `feed` withholds text that might still resolve
   * into the tool-call convention; when the turn ends unresolved (a plain JSON
   * reply such as `{"answer": 42}`) that withheld text is real assistant
   * content and must be emitted, not discarded.
   */
  finalize(): StreamEmit[] {
    return this.releaseHeld(this.lastAccumulated);
  }

  /** Emit the not-yet-sent suffix of `accumulated` as one content delta. */
  private emitContent(accumulated: string): StreamEmit[] {
    this.flushing = true;
    // After tool calls were emitted the accumulated text is the tool-call
    // JSON itself — never leak it as content.
    if (this.emittedToolCalls) {
      this.lastEmittedLen = accumulated.length;
      return [];
    }
    if (accumulated.length > this.lastEmittedLen) {
      const delta = accumulated.slice(this.lastEmittedLen);
      this.lastEmittedLen = accumulated.length;
      this.detector.markReleased(this.lastEmittedLen);
      return [{ delta: { content: delta } }];
    }
    return [];
  }

  /** Finish reason for the gateway flush stage. */
  finishReason(): 'tool_calls' | 'stop' {
    return this.emittedToolCalls ? 'tool_calls' : 'stop';
  }
}

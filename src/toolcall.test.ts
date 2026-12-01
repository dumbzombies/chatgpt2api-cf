import { describe, it, expect } from 'vitest';
import {
  buildToolProtocolSystemMessage,
  mustAnswerFromToolResult,
  selectPromptForTurn,
  tryParseToolCall,
  tryParseTruncatedToolCall,
  isTruncatedToolCallPrefix,
  buildUpstreamMessages,
  buildToolResultMessage,
  toOpenAIToolCalls,
  stripGenuiMarkers,
  selectSingleToolCall,
  toolChoiceName,
  toolCallFromUpstreamFrame,
  newReconSignals,
  scanInlineToolCall,
  scrubThinkBlocks,
  TOOL_CALL_REPLY_FORMAT,
  type ToolDefinition,
  type ParsedToolCall,
} from './toolcall';

const weatherTool: ToolDefinition = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get current weather for a city',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' }, unit: { type: 'string', enum: ['c', 'f'] } },
      required: ['city'],
    },
  },
};

const searchTool: ToolDefinition = {
  type: 'function',
  function: {
    name: 'web_search',
    description: 'Search the web',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
  },
};

describe('buildToolProtocolSystemMessage', () => {
  it('describes tools and the JSON reply convention', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool, searchTool]);
    expect(msg).toContain('get_weather');
    expect(msg).toContain('web_search');
    expect(msg).toContain('"tool_calls"');
    expect(msg).toContain(TOOL_CALL_REPLY_FORMAT);
  });

  it('tells the model tool results are authoritative over web search', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool]);
    expect(msg).toContain('A tool result is the authoritative, current answer');
    expect(msg).toContain('Never search the web');
  });

  it('leaves the wording unchanged for auto and undefined', () => {
    const plain = buildToolProtocolSystemMessage([weatherTool, searchTool]);
    expect(buildToolProtocolSystemMessage([weatherTool, searchTool], 'auto')).toBe(plain);
    expect(buildToolProtocolSystemMessage([weatherTool, searchTool], undefined)).toBe(plain);
    expect(plain).not.toContain('MANDATORY TOOL USE (this request)');
  });

  it('appends the mandatory clause for tool_choice "required"', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool], 'required');
    expect(msg).toContain('MANDATORY TOOL USE (this request):');
    expect(msg).toContain(
      'You MUST reply with a tool call. A plain-text answer is INVALID and will be rejected.'
    );
  });

  it('appends the named-tool clause for a named tool_choice', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool], {
      type: 'function',
      function: { name: 'get_weather' },
    });
    expect(msg).toContain('MANDATORY TOOL USE (this request):');
    expect(msg).toContain(
      'You MUST call the tool "get_weather". No other tool and no plain-text answer is acceptable.'
    );
  });

  it('keeps the full tool list in both mandatory cases', () => {
    const tools = [weatherTool, searchTool];
    const choices: Array<'required' | { type: 'function'; function: { name: string } }> = [
      'required',
      { type: 'function', function: { name: 'get_weather' } },
    ];
    for (const choice of choices) {
      const msg = buildToolProtocolSystemMessage(tools, choice);
      expect(msg).toContain('- get_weather(');
      expect(msg).toContain('- web_search(');
    }
  });
});

describe('tryParseToolCall', () => {
  it('parses a bare single-line tool call', () => {
    const r = tryParseToolCall('{"tool_calls":[{"name":"get_weather","arguments":{"city":"Paris"}}]}');
    expect(r).toEqual([{ name: 'get_weather', arguments: '{"city":"Paris"}' }]);
  });

  it('parses multiple tool calls', () => {
    const r = tryParseToolCall(
      '{"tool_calls":[{"name":"a","arguments":{"x":1}},{"name":"b","arguments":{"y":[2,3]}}]}',
    );
    expect(r).toEqual([
      { name: 'a', arguments: '{"x":1}' },
      { name: 'b', arguments: '{"y":[2,3]}' },
    ]);
  });

  it('parses nested argument objects', () => {
    const r = tryParseToolCall(
      '{"tool_calls":[{"name":"do","arguments":{"opts":{"deep":{"n":1}},"arr":[{"k":"v"}]}}]}',
    );
    expect(r).toEqual([
      { name: 'do', arguments: '{"opts":{"deep":{"n":1}},"arr":[{"k":"v"}]}' },
    ]);
  });

  it('accepts the function.name form', () => {
    const r = tryParseToolCall(
      '{"tool_calls":[{"function":{"name":"get_weather","arguments":"{\\"city\\":\\"Oslo\\"}"}}]}',
    );
    expect(r).toEqual([{ name: 'get_weather', arguments: '{"city":"Oslo"}' }]);
  });

  it('parses inside a ```json fenced block', () => {
    const r = tryParseToolCall(
      '```json\n{"tool_calls":[{"name":"get_weather","arguments":{"city":"Tokyo"}}]}\n```',
    );
    expect(r).toEqual([{ name: 'get_weather', arguments: '{"city":"Tokyo"}' }]);
  });

  it('parses inside a bare ``` fenced block', () => {
    const r = tryParseToolCall(
      '```\n{"tool_calls":[{"name":"f","arguments":{}}]}\n```',
    );
    expect(r).toEqual([{ name: 'f', arguments: '{}' }]);
  });

  it('accepts surrounding whitespace and no arguments', () => {
    expect(tryParseToolCall('\n\n  {"tool_calls":[{"name":"f"}]}  \n')).toEqual([
      { name: 'f', arguments: '{}' },
    ]);
    expect(tryParseToolCall('\t{"tool_calls":[{"name":"f","arguments":""}]} \n')).toEqual([
      { name: 'f', arguments: '{}' },
    ]);
  });

  it('parses string arguments that are valid JSON and keeps raw strings otherwise', () => {
    expect(
      tryParseToolCall('{"tool_calls":[{"name":"f","arguments":"{\\"a\\":1}"}]}'),
    ).toEqual([{ name: 'f', arguments: '{"a":1}' }]);
    expect(tryParseToolCall('{"tool_calls":[{"name":"f","arguments":"raw text"}]}')).toEqual([
      { name: 'f', arguments: 'raw text' },
    ]);
  });

  it.each([
    ['plain prose', 'Here is the weather in Paris: sunny, 22C.'],
    ['markdown mentioning JSON without tool_calls', '```json\n{"answer": 42}\n```'],
    ['prose wrapping a tool call', 'I will call {"tool_calls":[{"name":"f"}]} now.'],
    ['empty string', ''],
    ['whitespace only', '   '],
    ['empty tool_calls array', '{"tool_calls":[]}'],
    ['missing tool_calls key', '{}'],
    ['trailing comma', '{"tool_calls":[{"name":"f",}]}'],
    ['unquoted key', '{tool_calls: [1]}'],
    ['entry without a name', '{"tool_calls":[{"arguments":{}}]}'],
    ['null entry', '{"tool_calls":[null]}'],
    ['trailing prose after JSON', '{"tool_calls":[{"name":"f"}]}\nThanks!'],
    ['over 8000 chars', `{"tool_calls":[{"name":"f"}]}${'x'.repeat(8100)}`],
  ])('rejects %s', (_label, text) => {
    expect(tryParseToolCall(text)).toBeNull();
  });
});

// Lever 2 (arXiv 2407.04997) — the simpler `{"tool":…,"parameters":{…}}`
// dictation envelope maps too; the primary carrier format does not change.
describe('tryParseToolCall simple dictation envelope', () => {
  it('parses the simple envelope and stringifies arguments', () => {
    expect(tryParseToolCall('{"tool":"get_weather","parameters":{"city":"Paris"}}')).toEqual([
      { name: 'get_weather', arguments: '{"city":"Paris"}' },
    ]);
  });

  it('parses the simple envelope inside a fenced block and with whitespace', () => {
    expect(tryParseToolCall('```\n{"tool":"f","parameters":{"x":1}}\n```')).toEqual([
      { name: 'f', arguments: '{"x":1}' },
    ]);
    expect(tryParseToolCall('  {"tool":"f","parameters":{}}  ')).toEqual([
      { name: 'f', arguments: '{}' },
    ]);
  });

  it('normalizes simple-envelope arguments like the carrier does', () => {
    // Primitive parameters wrap as {value}, like the tool_calls path.
    expect(tryParseToolCall('{"tool":"f","parameters":3}')).toEqual([
      { name: 'f', arguments: '{"value":3}' },
    ]);
    // A JSON-embedded string parameters value is unwrapped.
    expect(tryParseToolCall('{"tool":"f","parameters":"{\\"a\\":1}"}')).toEqual([
      { name: 'f', arguments: '{"a":1}' },
    ]);
    // An unparsable string keeps the original bytes (never invents {}).
    expect(tryParseToolCall('{"tool":"f","parameters":"raw text"}')).toEqual([
      { name: 'f', arguments: 'raw text' },
    ]);
  });

  it('still rejects prose and non-envelope JSON alongside the simple shape', () => {
    expect(tryParseToolCall('The answer is 42.')).toBeNull();
    expect(tryParseToolCall('{"answer": 42}')).toBeNull();
    // No "tool" key: dictation absent, so nothing maps either way.
    expect(tryParseToolCall('{"parameters":{"city":"Paris"}}')).toBeNull();
  });
});

// Guards [audit:truncated-tool-json-leak]: the tool-call protocol JSON is a
// transport carrier, not an answer. When a limit (max_tokens / stop) cuts the
// reply mid-payload, the gateway must still recover the calls the model
// actually emitted instead of shipping the raw prefix as assistant content.
describe('tryParseTruncatedToolCall', () => {
  it('recovers a call whose arguments string was cut mid-value', () => {
    expect(
      tryParseTruncatedToolCall('{"tool_calls":[{"name":"search_docs","arguments":{"query":"streamin')
    ).toEqual([{ name: 'search_docs', arguments: '{"query":"streamin' }]);
  });

  it('recovers a call cut before any argument bytes', () => {
    expect(tryParseTruncatedToolCall('{"tool_calls":[{"name":"sea')).toEqual([
      { name: 'sea', arguments: '{}' },
    ]);
  });

  it('recovers several calls and keeps the truncated last one', () => {
    expect(
      tryParseTruncatedToolCall(
        '{"tool_calls":[{"name":"a","arguments":{"x":1}},{"name":"b","arguments":{"y":'
      )
    ).toEqual([
      { name: 'a', arguments: '{"x":1}' },
      { name: 'b', arguments: '{"y":' },
    ]);
  });

  it.each([
    ['protocol prefix with no recoverable name', '{"tool_calls":['],
    ['entry before any name', '{"tool_calls":[{"argu'],
    ['plain prose', 'Here is the weather in Paris.'],
    ['plain JSON answer', '{"answer": 42}'],
    ['empty string', ''],
  ])('returns nothing for %s', (_label, text) => {
    // null = "not a truncated payload", [] = "payload but no recoverable call";
    // both mean the same for callers: nothing becomes assistant content.
    expect(tryParseTruncatedToolCall(text) ?? []).toEqual([]);
  });

  it('does not salvage a payload that already parses completely', () => {
    // The complete path owns that text; salvaging it here would emit a second
    // set of calls with different ids for one model reply. null = "not mine".
    expect(tryParseTruncatedToolCall('{"tool_calls":[{"name":"f","arguments":{"a":1}}]}')).toBeNull();
  });

  // The simple envelope gets the same salvage treatment: a cut inside the
  // carrier is a transport artifact, never an answer.
  it('recovers a simple-envelope call cut mid-parameters', () => {
    expect(tryParseTruncatedToolCall('{"tool":"search_docs","parameters":{"query":"streamin')).toEqual([
      { name: 'search_docs', arguments: '{"query":"streamin' },
    ]);
  });

  it('recovers a simple-envelope call cut before any parameter bytes', () => {
    expect(tryParseTruncatedToolCall('{"tool":"sea')).toEqual([{ name: 'sea', arguments: '{}' }]);
    expect(tryParseTruncatedToolCall('{"tool":"f","parameters":')).toEqual([
      { name: 'f', arguments: '{}' },
    ]);
  });

  it('recovers a simple-envelope argument object the cut left open', () => {
    // Mirrors the carrier path: a trailing structural byte the cut left
    // dangling is dropped, what parses round-trips, the rest keeps raw bytes.
    expect(tryParseTruncatedToolCall('{"tool":"f","parameters":{"a":{"b":1}')).toEqual([
      { name: 'f', arguments: '{"a":{"b":1' },
    ]);
    expect(tryParseTruncatedToolCall('{"tool":"f","parameters":{"a":1')).toEqual([
      { name: 'f', arguments: '{"a":1' },
    ]);
  });

  it('rejects a cut inside a complete simple envelope', () => {
    // Complete JSON stays with the normal path — a genuine `{"tool":…}`
    // mention must not be salvaged twice.
    expect(tryParseTruncatedToolCall('{"tool":"f","parameters":{"a":1}}')).toBeNull();
  });

  it.each([
    ['simple header with no name', '{"tool":'],
    ['simple opener cut before the colon', '{"tool"'],
    ['simple header without any quote to read', '{"tool":   '],
  ])('returns nothing for simple %s', (_label, text) => {
    expect(tryParseTruncatedToolCall(text) ?? []).toEqual([]);
  });
});

describe('isTruncatedToolCallPrefix', () => {
  it('recognizes an interrupted protocol payload', () => {
    expect(isTruncatedToolCallPrefix('{"tool_calls":[')).toBe(true);
    expect(isTruncatedToolCallPrefix('  {"tool_calls" : [ {"name":"se')).toBe(true);
  });

  it('recognizes an interrupted simple-envelope payload too', () => {
    expect(isTruncatedToolCallPrefix('{"tool":')).toBe(true);
    expect(isTruncatedToolCallPrefix('  {"tool" : {"search')).toBe(true);
    expect(isTruncatedToolCallPrefix('{"tool":"sea')).toBe(true);
    expect(isTruncatedToolCallPrefix('{"tool":  ')).toBe(true);
  });

  it.each([
    ['plain prose', 'Here is the answer.'],
    ['plain JSON answer', '{"answer": 42}'],
    ['plain JSON answer over a line break', '{\n"answer": 42\n}'],
    ['another tool JSON mention inside a JSON answer', '{"response": {"tool": null, "ok": true}}'],
    ['fenced tool call', '```json\n{"tool_calls":[{"name":"f"}]}\n```'],
    ['empty string', ''],
  ])('rejects %s', (_label, text) => {
    expect(isTruncatedToolCallPrefix(text)).toBe(false);
  });
});

describe('buildUpstreamMessages', () => {
  it('maps system messages', () => {
    const out = buildUpstreamMessages([
      { role: 'system', content: 'You are helpful.' },
    ]);
    expect(out).toEqual([
      {
        author: { role: 'system' },
        content: { content_type: 'text', parts: ['You are helpful.'] },
      },
    ]);
  });

  it('maps user text and joins text parts', () => {
    const out = buildUpstreamMessages([
      { role: 'user', content: 'hi' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look at' },
          { type: 'image_url', image_url: { url: 'https://x/y.png' } },
          { type: 'input_text', text: ' this' },
        ] as any,
      },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'u' } }] as any },
      { role: 'user', content: [] as any },
    ]);
    expect(out[0]).toEqual({
      author: { role: 'user' },
      content: { content_type: 'text', parts: ['hi'] },
    });
    expect(out[1]).toEqual({
      author: { role: 'user' },
      content: { content_type: 'text', parts: ['look at\n this'] },
    });
    expect(out[2]).toEqual({
      author: { role: 'user' },
      content: { content_type: 'text', parts: [''] },
    });
    expect(out[3]).toEqual({
      author: { role: 'user' },
      content: { content_type: 'text', parts: [''] },
    });
  });

  it('maps assistant with tool_calls to the single-line JSON convention', () => {
    const out = buildUpstreamMessages([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ name: 'get_weather', arguments: '{"city":"Paris"}' }],
      },
    ]);
    expect(out[0].author.role).toBe('assistant');
    expect(out[0].content.parts[0]).toBe(
      '{"tool_calls":[{"name":"get_weather","arguments":{"city":"Paris"}}]}',
    );
  });

  // Guards [audit:assistant-text-with-tool-calls-dropped]: OpenAI lets one
  // assistant turn carry prose AND tool calls ("looking that up…" + the call),
  // and that prose is history the model must still see on later turns. Dropping
  // it made the model deny its own prior words while the request returned 200.
  it('keeps the assistant text of a message that also carries tool_calls', () => {
    const out = buildUpstreamMessages([
      {
        role: 'assistant',
        content: 'Looking up TCK-900 now.',
        tool_calls: [{ name: 'get_weather', arguments: '{"city":"Paris"}' }],
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].author.role).toBe('assistant');
    // The canonical tool-call line must survive byte-identical so the protocol
    // example the model imitates never gains prose around the JSON.
    expect(out[0].content.parts).toContain(
      '{"tool_calls":[{"name":"get_weather","arguments":{"city":"Paris"}}]}',
    );
    expect(out[0].content.parts).toContain('Looking up TCK-900 now.');
  });

  it('keeps invalid tool_call argument strings as raw strings in the JSON payload', () => {
    const out = buildUpstreamMessages([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ name: 'f', arguments: 'raw text' }],
      },
    ]);
    expect(out[0].content.parts[0]).toBe('{"tool_calls":[{"name":"f","arguments":"raw text"}]}');
  });

  it('maps plain assistant text', () => {
    const out = buildUpstreamMessages([
      { role: 'assistant', content: 'All done.' },
    ]);
    expect(out).toEqual([
      {
        author: { role: 'assistant' },
        content: { content_type: 'text', parts: ['All done.'] },
      },
    ]);
  });

  it('maps tool results to author.name from name or tool_call_id', () => {
    const out = buildUpstreamMessages([
      { role: 'tool', content: 'Sunny 22C', name: 'get_weather' },
      { role: 'tool', content: 'result', tool_call_id: 'call_ABC123xyz' },
      { role: 'tool', content: 'fallback' },
    ]);
    expect(out[0]).toEqual({
      author: { role: 'tool', name: 'get_weather' },
      content: { content_type: 'text', parts: ['Sunny 22C'] },
    });
    expect(out[1].author.name).toBe('ABC123xyz');
    expect(out[2].author.name).toBe('tool');
  });

  it('round-trips a full tool loop', () => {
    const msgs = [
      { role: 'system', content: 'proto' } as const,
      { role: 'user', content: 'weather in Paris?' } as const,
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ name: 'get_weather', arguments: '{"city":"Paris"}' }],
      } as const,
      { role: 'tool', name: 'get_weather', content: 'Sunny 22C' } as const,
    ];
    const out = buildUpstreamMessages(msgs as any);
    expect(out.map((m) => m.author.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(out[2].content.parts[0]).toContain('"tool_calls"');
    expect(out[3].author.name).toBe('get_weather');
  });
});

describe('buildToolResultMessage', () => {
  it('builds a tool-role upstream message', () => {
    expect(buildToolResultMessage('get_weather', 'Sunny 22C')).toEqual({
      author: { role: 'tool', name: 'get_weather' },
      content: { content_type: 'text', parts: ['Sunny 22C'] },
    });
  });
});

describe('toOpenAIToolCalls', () => {
  it('converts parsed calls to wire format with call_ ids', () => {
    const out = toOpenAIToolCalls([
      { name: 'get_weather', arguments: '{"city":"Paris"}' },
      { name: 'f', arguments: '{}' },
    ]);
    expect(out).toHaveLength(2);
    for (const tc of out) {
      expect(tc.type).toBe('function');
      expect(tc.id).toMatch(/^call_[a-zA-Z0-9]{22}$/);
      expect(typeof tc.function.name).toBe('string');
      expect(typeof tc.function.arguments).toBe('string');
    }
    expect(out[0].function).toEqual({ name: 'get_weather', arguments: '{"city":"Paris"}' });
  });

  it('generates unique ids', () => {
    const out = toOpenAIToolCalls(
      Array.from({ length: 20 }, (_, i) => ({ name: `t${i}`, arguments: '{}' })),
    );
    expect(new Set(out.map((t) => t.id)).size).toBe(20);
  });
});

describe('stripGenuiMarkers', () => {
  it('removes wrapped fragments including the markers', () => {
    expect(stripGenuiMarkers('a\ue200b\ue201c')).toBe('ac');
    expect(stripGenuiMarkers('\ue200{"ui":true}\ue201text')).toBe('text');
    expect(stripGenuiMarkers('x \ue200 \n y \ue201 z')).toBe('x  z');
  });

  it('removes stray markers without a pair', () => {
    expect(stripGenuiMarkers('orphan \ue200 marker')).toBe('orphan  marker');
    expect(stripGenuiMarkers('\ue201tail')).toBe('tail');
    expect(stripGenuiMarkers('no markers here')).toBe('no markers here');
  });

  it('handles multiple fragments in one string', () => {
    expect(stripGenuiMarkers('\ue200a\ue201mid\ue200b\ue201end')).toBe('midend');
  });
});

describe('selectSingleToolCall', () => {
  const three: ParsedToolCall[] = [
    { name: 'get_temp', arguments: '{"city":"Paris"}' },
    { name: 'get_wind', arguments: '{"city":"Paris"}' },
    { name: 'get_humidity', arguments: '{"city":"Paris"}' },
  ];

  it('keeps the first call when no tool is demanded', () => {
    expect(selectSingleToolCall(three, null)).toEqual([three[0]]);
  });

  it('keeps the demanded call even when it is not first', () => {
    expect(selectSingleToolCall(three, 'get_humidity')).toEqual([three[2]]);
  });

  it('falls back to the first call when the demanded name was not called', () => {
    expect(selectSingleToolCall(three, 'ghost_tool')).toEqual([three[0]]);
  });

  it('returns zero and one-call arrays unchanged', () => {
    expect(selectSingleToolCall([], 'get_temp')).toEqual([]);
    expect(selectSingleToolCall([three[1]], null)).toEqual([three[1]]);
  });
});

describe('toolChoiceName', () => {
  it('reads the name from a named tool_choice', () => {
    expect(toolChoiceName({ type: 'function', function: { name: 'get_temp' } })).toBe('get_temp');
  });

  it('returns null for the string choices and for malformed objects', () => {
    expect(toolChoiceName('required')).toBeNull();
    expect(toolChoiceName('auto')).toBeNull();
    expect(toolChoiceName(undefined)).toBeNull();
    expect(toolChoiceName({ function: { name: '' } })).toBeNull();
    expect(toolChoiceName({ function: {} })).toBeNull();
  });
});

describe('buildToolProtocolSystemMessage single-call directive', () => {
  it('is absent by default and when singleCall is false', () => {
    const plain = buildToolProtocolSystemMessage([weatherTool, searchTool]);
    expect(plain).not.toContain('exactly ONE tool call');
    expect(
      buildToolProtocolSystemMessage([weatherTool, searchTool], undefined, { singleCall: false })
    ).toBe(plain);
  });

  it('appends the one-call directive and keeps the tool list', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool, searchTool], undefined, { singleCall: true });
    expect(msg).toContain('SINGLE TOOL CALL (this request):');
    expect(msg).toContain('exactly ONE tool call');
    expect(msg).toContain('- get_weather(');
    expect(msg).toContain('- web_search(');
  });

  it('stacks with the mandatory clause under tool_choice "required"', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool], 'required', { singleCall: true });
    expect(msg).toContain('You MUST reply with a tool call.');
    expect(msg).toContain('exactly ONE tool call');
  });
});

// Fix C1 — the mapping table only recognises a call when a name AND an
// argument payload actually survive; prose is never a call, and an unknown name
// is recorded as unmapped rather than invented.
describe('toolCallFromUpstreamFrame (C1 mapping table)', () => {
  const declared = new Set(['get_weather', 'write_file']);

  it('maps a frame addressing a declared tool by recipient', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      { author: { role: 'assistant' }, recipient: 'get_weather', content: { content_type: 'text', parts: [{ city: 'Tokyo' }] } },
      declared,
      recon
    );
    expect(calls).toEqual([{ name: 'get_weather', arguments: '{"city":"Tokyo"}' }]);
    expect(recon.sawRecipient).toBe(true);
    expect(recon.mappedToToolCalls).toBe(true);
    expect(recon.decisionReason).toBe('mapped:recipient');
  });

  it('maps a recipient frame carrying its arguments as a JSON string', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      { recipient: 'write_file', content: { content_type: 'text', parts: ['{"path":"a.txt","content":"hi"}'] } },
      declared,
      recon
    );
    // Key order follows the frame's own payload; nothing is reordered.
    expect(calls).toEqual([{ name: 'write_file', arguments: '{"path":"a.txt","content":"hi"}' }]);
  });

  it('never maps a recipient the caller did not declare', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      { recipient: 'delete_everything', content: { content_type: 'text', parts: [{ x: 1 }] } },
      declared,
      recon
    );
    expect(calls).toBeNull();
    expect(recon.sawRecipient).toBe(true);
    expect(recon.mappedToToolCalls).toBe(false);
    expect(recon.decisionReason).toBe('unmapped:unknown_recipient');
  });

  it('maps a {name, parameters} content block', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      { content: { content_type: 'text', parts: [{ name: 'get_weather', parameters: { city: 'Oslo' } }] } },
      declared,
      recon
    );
    expect(calls).toEqual([{ name: 'get_weather', arguments: '{"city":"Oslo"}' }]);
    expect(recon.sawFunctionBlock).toBe(true);
    expect(recon.decisionReason).toBe('mapped:function_block');
  });

  it('maps a native tool_calls array, dropping names the caller never declared', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      {
        metadata: {
          tool_calls: [
            { name: 'get_weather', arguments: { city: 'Rome' } },
            { name: 'not_declared', arguments: {} },
          ],
        },
      },
      declared,
      recon
    );
    expect(calls).toEqual([{ name: 'get_weather', arguments: '{"city":"Rome"}' }]);
  });

  it('maps the carrier JSON at ANY offset (prose first, payload later)', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      {
        content: {
          content_type: 'text',
          parts: ['I attempted to invoke the writing tool. {"tool_calls":[{"name":"write_file","arguments":{"path":"hello.txt","content":"hi"}}]}'],
        },
      },
      declared,
      recon
    );
    expect(calls?.[0].name).toBe('write_file');
    expect(recon.decisionReason).toBe('mapped:inline_json');
    expect(recon.mappedToToolCalls).toBe(true);
  });

  it('returns null for prose and reports flush:prose', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      { content: { content_type: 'text', parts: ['Beijing is sunny, about 22 degrees.'] } },
      declared,
      recon
    );
    expect(calls).toBeNull();
    expect(recon.mappedToToolCalls).toBe(false);
    expect(recon.decisionReason).toBe('flush:prose');
  });

  it('returns null for an unparseable argument payload instead of inventing {}', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      { recipient: 'get_weather', content: { content_type: 'text', parts: ['{not json'] } },
      declared,
      recon
    );
    expect(calls).toBeNull();
    expect(recon.decisionReason).toBe('unmapped:unparseable');
  });
});

// Lever 1 (arXiv 2407.04997) — a fake-tool worked example anchors the exact
// one-line JSON the model must emit; the fake names must never collide with a
// real declared tool.
describe('buildToolProtocolSystemMessage worked example', () => {
  it('shows the fake-tool example in every wording variant', () => {
    const plain = buildToolProtocolSystemMessage([weatherTool]);
    const required = buildToolProtocolSystemMessage([weatherTool], 'required');
    const named = buildToolProtocolSystemMessage([weatherTool], {
      type: 'function',
      function: { name: 'get_weather' },
    });
    for (const msg of [plain, required, named]) {
      expect(msg).toContain('{"tool_calls":[{"name":"get_weather","arguments":{"city":"Oslo","units":"celsius"}}]}');
      expect(msg).toContain('NOT actually available');
    }
  });

  it('keeps the example tools out of the real tool list section', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool]);
    // The example tools appear only inside the WORKED EXAMPLE block, not in the
    // tool-list section that lists real available tools.
    const toolsSection = msg.split('WORKED EXAMPLE')[0];
    expect(toolsSection).not.toContain('set_reminder');
    expect(toolsSection).not.toContain('- get_weather({"city": string');
  });
});

// Lever 3 — under a mandatory tool_choice the plain-text escape hatch is
// replaced (it contradicts the MANDATORY block and matches the measured
// prose-refusal failure); under auto it stays so decline semantics survive.
describe('buildToolProtocolSystemMessage escape hatch (mandatory choice)', () => {
  it('replaces the escape sentence under tool_choice "required"', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool], 'required');
    expect(msg).toContain('A plain-text answer is never acceptable this turn.');
    expect(msg).not.toContain('If — and only if');
    expect(msg).toContain('MANDATORY TOOL USE (this request)');
  });

  it('replaces the escape sentence under a named tool_choice', () => {
    const msg = buildToolProtocolSystemMessage([weatherTool], {
      type: 'function',
      function: { name: 'get_weather' },
    });
    expect(msg).toContain('A plain-text answer is never acceptable this turn.');
    expect(msg).not.toContain('If — and only if');
  });

  it('keeps the escape sentence under auto and undefined', () => {
    for (const msg of [
      buildToolProtocolSystemMessage([weatherTool]),
      buildToolProtocolSystemMessage([weatherTool], 'auto'),
    ]) {
      expect(msg).toContain('If — and only if');
      expect(msg).not.toContain('A plain-text answer is never acceptable this turn.');
    }
  });
});


// Fix A4 — the second attempt re-asserts the mandate in the protocol frame.
describe('buildToolProtocolSystemMessage re-assertion (A4)', () => {
  it('appends the enforced-call block only when reassert is set', () => {
    const plain = buildToolProtocolSystemMessage([weatherTool], 'required');
    expect(plain).not.toContain('MANDATORY FUNCTION CALL (ENFORCED)');
    const enforced = buildToolProtocolSystemMessage([weatherTool], 'required', { reassert: true });
    expect(enforced).toContain('MANDATORY FUNCTION CALL (ENFORCED)');
    expect(enforced).toContain('A prose reply is discarded and the request fails with an error.');
    expect(enforced).toContain(TOOL_CALL_REPLY_FORMAT);
  });

  it('names the demanded tool in the enforced block', () => {
    const msg = buildToolProtocolSystemMessage(
      [weatherTool],
      { type: 'function', function: { name: 'get_weather' } },
      { reassert: true }
    );
    expect(msg).toContain('{"tool_calls":[{"name":"get_weather","arguments":{}}]}');
  });
});

// Lever 5 (comfyui_LLM_party think-strip) — reasoning blocks are stripped from
// a call-detection COPY only: a payload wrapped in reasoning tags still maps,
// the mapping channel stays 'mapped:inline_json', and nothing that ships is
// ever the scrubbed text. (The tags are spelled with escapes here so this
// file never carries a literal reasoning tag pair.)
const THINK = '\x3Cthink>';
const THINK_CLOSE = '\x3C/think>';
const THINKING = '\x3Cthinking>';
const THINKING_CLOSE = '\x3C/thinking>';

describe('scrubThinkBlocks', () => {
  it('removes the tag pairs but keeps the wrapped text', () => {
    expect(scrubThinkBlocks(`lead${THINK}reasoning${THINK_CLOSE}tail`)).toBe('leadreasoningtail');
    expect(scrubThinkBlocks(`${THINK}reasoning only${THINK_CLOSE}`)).toBe('reasoning only');
    expect(scrubThinkBlocks(`lead${THINKING}more${THINKING_CLOSE}tail`)).toBe('leadmoretail');
    expect(scrubThinkBlocks('no tags here')).toBe('no tags here');
  });

  it('drops an unclosed reasoning tag and stray tags', () => {
    expect(scrubThinkBlocks(`lead${THINK}open reasoning without a closer`)).toBe(
      'leadopen reasoning without a closer'
    );
    expect(scrubThinkBlocks('a\x3Cthink>b\x3C/think>c')).toBe('abc');
  });
});

describe('tryParseToolCall think-scrub mapping', () => {
  it('maps a tool payload a reasoning block wraps', () => {
    expect(
      tryParseToolCall(
        `${THINK}{"tool_calls":[{"name":"f","arguments":{}}]}${THINK_CLOSE}`
      )
    ).toEqual([{ name: 'f', arguments: '{}' }]);
  });

  it('leaves payloads with surrounding prose to the inline scanner', () => {
    // The strict parser only maps a full-reply candidate; text before the
    // payload (inside or outside the tags) is the ANY-offset scan's shape.
    expect(
      tryParseToolCall(
        `${THINK}I will look it up now.${THINK_CLOSE}{"tool_calls":[{"name":"f","arguments":{}}]}`
      )
    ).toBeNull();
    expect(
      tryParseToolCall(
        `${THINK}{"tool_calls":[{"name":"f","arguments":{}}]}${THINK_CLOSE}plain summary`
      )
    ).toBeNull();
  });

  it('never maps reasoning prose into calls', () => {
    expect(tryParseToolCall(`${THINK}I should call the get_weather tool now.${THINK_CLOSE}`)).toBeNull();
    expect(tryParseToolCall(`${THINK}{"tool_calls" mentioned but never finished${THINK_CLOSE}`)).toBeNull();
  });
});

describe('scanInlineToolCall think-scrub and mapping channel', () => {
  it('maps a think-wrapped payload after released prose', () => {
    expect(
      scanInlineToolCall(`Sure, checking now. ${THINKING}thinking${THINKING_CLOSE}{"tool_calls":[{"name":"f"}]}`)
    ).toEqual([{ name: 'f', arguments: '{}' }]);
  });

  it('maps payloads interleaved with and wrapped by reasoning tags', () => {
    expect(
      scanInlineToolCall(`let me begin${THINK}re going${THINK_CLOSE}{"tool_calls":[{"name":"f","arguments":{}}]}`)
    ).toEqual([{ name: 'f', arguments: '{}' }]);
    expect(
      scanInlineToolCall(
        `${THINK}{"tool_calls":[{"name":"f","arguments":{}}]}${THINK_CLOSE}plain summary`
      )
    ).toEqual([{ name: 'f', arguments: '{}' }]);
    expect(
      scanInlineToolCall(`${THINK}musing${THINK_CLOSE}{"tool":"f","parameters":{"a":1}}`)
    ).toEqual([{ name: 'f', arguments: '{"a":1}' }]);
  });
});

describe('toolCallFromUpstreamFrame simple envelope channel', () => {
  it('maps simple-envelope dictation as inline_json, like the carrier', () => {
    const recon = newReconSignals();
    const calls = toolCallFromUpstreamFrame(
      {},
      new Set(['get_weather']),
      recon,
      { text: `${THINK}thinking${THINK_CLOSE}{"tool":"get_weather","parameters":{"city":"Oslo"}}` }
    );
    expect(calls).toEqual([{ name: 'get_weather', arguments: '{"city":"Oslo"}' }]);
    expect(recon.mappedToToolCalls).toBe(true);
    expect(recon.decisionReason).toBe('mapped:inline_json');
  });
});

// ─── Continuation-turn prompting (Step 8) ───────────────────────────────────

describe('Continuation-turn prompting', () => {
  it('selectPromptForTurn returns continuation prompt when isContinuation=true', () => {
    const msg = selectPromptForTurn(true, [weatherTool], 'required');
    expect(msg).toContain('CONTINUATION');
    expect(msg).not.toContain('BEHAVIORAL RULE');
  });

  it('selectPromptForTurn returns first-turn prompt when isContinuation=false', () => {
    const msg = selectPromptForTurn(false, [weatherTool], 'required');
    expect(msg).toContain('BEHAVIORAL RULE');
    expect(msg).not.toContain('CONTINUATION');
  });

  it('continuation prompt includes synthesis instruction at top', () => {
    const msg = selectPromptForTurn(true, [weatherTool]);
    expect(msg).toContain('You just called a tool and received the result above');
    expect(msg).toContain('Synthesize that tool result');
  });

  it('continuation prompt includes the tool list', () => {
    const msg = selectPromptForTurn(true, [weatherTool]);
    expect(msg).toContain('get_weather');
  });

  it('continuation prompt rewords mandatory block for continuation context', () => {
    const msg = selectPromptForTurn(true, [weatherTool], 'required');
    expect(msg).toContain('synthesize the tool result above');
    // Must NOT contain the first-turn wording
    expect(msg).not.toContain('You MUST reply with a tool call');
  });

  it('continuation prompt omits reassert block even when opts.reassert is true', () => {
    const msg = selectPromptForTurn(true, [weatherTool], 'required', { reassert: true, reassertToolName: 'get_weather' });
    expect(msg).not.toContain('MANDATORY FUNCTION CALL (ENFORCED)');
  });
});

describe('mustAnswerFromToolResult', () => {
  it('true when last message is tool and search is not true', () => {
    expect(mustAnswerFromToolResult({
      messages: [{ role: 'user' }, { role: 'tool' }],
    })).toBe(true);
  });

  it('false when last message is not tool', () => {
    expect(mustAnswerFromToolResult({
      messages: [{ role: 'user' }, { role: 'assistant' }],
    })).toBe(false);
  });

  it('false when search is explicitly true', () => {
    expect(mustAnswerFromToolResult({
      messages: [{ role: 'user' }, { role: 'tool' }],
      search: true,
    })).toBe(false);
  });

  it('false for empty messages', () => {
    expect(mustAnswerFromToolResult({ messages: [] })).toBe(false);
  });
});

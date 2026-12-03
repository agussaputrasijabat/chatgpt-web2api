import { describe, expect, test } from 'bun:test';
import {
  createToolParser,
  normalizeFunctions,
  normalizeTools,
  parseToolChoice,
  sanitizeAssistantText,
  toolsPrompt,
} from '../src/openai/tools.mjs';
import { buildConversation } from '../src/openai/messages.mjs';
import { authenticate } from '../src/lib/auth.mjs';
import { HttpError } from '../src/lib/http.mjs';

const weatherTool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get current weather',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
};

const functions = normalizeFunctions([weatherTool]);

describe('tool parsing', () => {
  test('extracts a single tag call and removes it from text', () => {
    const parser = createToolParser({ functions });
    const result = parser.parse('Sure.\n<tool_call>{"name":"get_weather","arguments":{"city":"Jakarta"}}</tool_call>\nDone.');
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].name).toBe('get_weather');
    expect(JSON.parse(result.calls[0].arguments)).toEqual({ city: 'Jakarta' });
    expect(result.text).toBe('Sure.\n\nDone.');
  });

  test('extracts parallel calls in order', () => {
    const parser = createToolParser({ functions });
    const result = parser.parse(
      '<tool_call>{"name":"get_weather","arguments":{"city":"A"}}</tool_call>\n<tool_call>{"name":"get_weather","arguments":{"city":"B"}}</tool_call>',
    );
    expect(result.calls.map((call) => JSON.parse(call.arguments).city)).toEqual(['A', 'B']);
    expect(result.text).toBe('');
  });

  test('keeps stable ids across repeated parses', () => {
    const parser = createToolParser({ functions });
    const text = '<tool_call>{"name":"get_weather","arguments":{"city":"X"}}</tool_call>';
    expect(parser.parse(text).calls[0].id).toBe(parser.parse(text).calls[0].id);
  });

  test('parses fenced json only for known tools', () => {
    const parser = createToolParser({ functions });
    const known = parser.parse('```json\n{"tool_calls":[{"name":"get_weather","arguments":{"city":"X"}}]}\n```');
    expect(known.calls).toHaveLength(1);

    const unknown = parser.parse('```json\n{"name":"rm_rf","arguments":{"path":"/"}}\n```');
    expect(unknown.calls).toHaveLength(0);
    expect(unknown.text).toContain('rm_rf');
  });

  test('holds back an unclosed tag', () => {
    const parser = createToolParser({ functions });
    const result = parser.parse('Hello\n<tool_call>{"name":"get_weather","arguments":{}}');
    expect(result.calls).toHaveLength(0);
    expect(result.text).toBe('Hello');
  });

  test('forced tool choice accepts bare arguments json', () => {
    const parser = createToolParser({
      functions,
      toolChoice: { type: 'function', function: { name: 'get_weather' } },
    });
    const result = parser.parse('{"city":"Bandung"}');
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].name).toBe('get_weather');
    expect(JSON.parse(result.calls[0].arguments)).toEqual({ city: 'Bandung' });
    expect(result.text).toBe('');
  });

  test('does not parse when no tools are declared', () => {
    const parser = createToolParser({ functions: [] });
    const result = parser.parse('<tool_call>{"name":"get_weather","arguments":{}}</tool_call>');
    expect(result.calls).toHaveLength(0);
  });

  test('applies stop sequences', () => {
    const parser = createToolParser({ functions, stop: ['STOP'] });
    const result = parser.parse('hello STOP world');
    expect(result.text).toBe('hello');
  });

  test('normalizes openai and responses tool shapes', () => {
    const normalized = normalizeTools([
      { type: 'web_search' },
      { type: 'custom', name: 'apply_patch', description: 'patch files' },
      { type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } },
    ]);
    expect(normalized.builtins.webSearch).toBe(true);
    expect(normalized.customNames.has('apply_patch')).toBe(true);
    const merged = normalizeFunctions(normalized.functions);
    expect(merged.map((tool) => tool.function.name)).toEqual(['apply_patch', 'lookup']);
    expect(merged[0].function.parameters.required).toEqual(['input']);
  });

  test('compacts large tool schemas when requested', () => {
    const complex = normalizeFunctions([
      {
        type: 'function',
        function: {
          name: 'complex',
          description: 'x'.repeat(500),
          parameters: {
            type: 'object',
            properties: {
              command: { type: 'string', description: 'y'.repeat(500) },
              timeout: { type: 'number' },
              tags: { type: 'array', items: { type: 'string' }, description: 'z'.repeat(500) },
            },
            required: ['command'],
          },
        },
      },
    ]);
    const full = toolsPrompt(complex, {});
    const compact = toolsPrompt(complex, { compact: true });
    expect(compact.length).toBeLessThan(full.length);
    expect(compact).toContain('command: string');
    expect(compact).toContain('timeout?: number');
    expect(compact).toContain('tags?: string[]');
    expect(compact).toContain('Argument shapes are abbreviated');
  });

  test('renders a tool catalog and calling convention', () => {
    const prompt = toolsPrompt(functions, { toolChoice: 'required' });
    expect(prompt).toContain('get_weather');
    expect(prompt).toContain('<tool_call>');
    expect(prompt).toContain('MUST call at least one tool');
  });
});

describe('output sanitizer', () => {
  test('strips escape markers', () => {
    expect(sanitizeAssistantText('Hi <escape></escape>there')).toBe('Hi there');
  });

  test('strips intelligent ui components but keeps text', () => {
    const text = '<row gap={4}><icon name="cloud-sun"/><title>31°C</title>Partly cloudy</row>';
    const clean = sanitizeAssistantText(text);
    expect(clean).not.toContain('<');
    expect(clean).toContain('31°C');
    expect(clean).toContain('Partly cloudy');
  });

  test('does not touch fenced code blocks', () => {
    const text = 'Example:\n```html\n<row><box>x</box></row>\n```';
    const clean = sanitizeAssistantText(text);
    expect(clean).toContain('<row><box>x</box></row>');
  });

  test('holds an incomplete trailing tag', () => {
    expect(sanitizeAssistantText('Hello <ro')).toBe('Hello');
  });
});

describe('conversation rendering', () => {
  test('renders tool calls and tool results into a transcript', () => {
    const { prompt } = buildConversation(
      [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Weather in Jakarta?' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Jakarta"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"temp":31}' },
      ],
      { toolInstructions: 'TOOLS HERE' },
    );

    expect(prompt).toContain('You are helpful.');
    expect(prompt).toContain('TOOLS HERE');
    expect(prompt).toContain('[user]\nWeather in Jakarta?');
    expect(prompt).toContain('<tool_call>{"name":"get_weather","arguments":{"city":"Jakarta"}}</tool_call>');
    expect(prompt).toContain('<tool_result name="get_weather" call_id="call_1">');
    expect(prompt).toContain('Continue the task');
  });

  test('inlines a single user turn', () => {
    const { prompt } = buildConversation([{ role: 'user', content: 'hi' }], { systemPrompt: 'S' });
    expect(prompt).toBe('S\n\nhi');
  });
});

describe('parseToolChoice', () => {
  test('maps shapes', () => {
    expect(parseToolChoice('auto').mode).toBe('auto');
    expect(parseToolChoice('none').mode).toBe('none');
    expect(parseToolChoice('required').mode).toBe('required');
    expect(parseToolChoice({ type: 'function', function: { name: 'x' } })).toEqual({ mode: 'named', name: 'x' });
    expect(parseToolChoice({ type: 'function', name: 'y' })).toEqual({ mode: 'named', name: 'y' });
  });
});

describe('api key auth', () => {
  const ctx = { config: { apiKeys: ['secret-key'] } };

  test('accepts bearer token', () => {
    const request = new Request('http://localhost/v1/models', {
      headers: { authorization: 'Bearer secret-key' },
    });
    expect(() => authenticate(ctx, request)).not.toThrow();
  });

  test('accepts x-api-key', () => {
    const request = new Request('http://localhost/v1/models', {
      headers: { 'x-api-key': 'secret-key' },
    });
    expect(() => authenticate(ctx, request)).not.toThrow();
  });

  test('rejects missing or wrong key', () => {
    const missing = new Request('http://localhost/v1/models');
    expect(() => authenticate(ctx, missing)).toThrow(HttpError);
    const wrong = new Request('http://localhost/v1/models', { headers: { authorization: 'Bearer nope' } });
    expect(() => authenticate(ctx, wrong)).toThrow(HttpError);
  });

  test('is a no-op when no keys are configured', () => {
    const request = new Request('http://localhost/v1/models');
    expect(() => authenticate({ config: { apiKeys: [] } }, request)).not.toThrow();
  });
});

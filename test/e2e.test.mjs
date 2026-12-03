import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dir, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-web2api-test-'));

let mock;
let server;
let base;
let health;
let lastPrompt = '';

const weatherTool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get current weather',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};

function conversationStream(prompt) {
  const encoder = new TextEncoder();
  const conversationId = crypto.randomUUID();
  const messageId = crypto.randomUUID();
  const events = [];

  const emit = (text, status = 'in_progress') => {
    events.push({
      conversation_id: conversationId,
      message: {
        id: messageId,
        author: { role: 'assistant' },
        status,
        content: { content_type: 'text', parts: [text] },
      },
    });
  };

  if (prompt.includes('Continue the task using the tool results above.')) {
    emit('It is ');
    emit('It is sunny in Jakarta.', 'finished_successfully');
  } else if (prompt.includes('CUSTOM')) {
    emit(
      '<tool_call>{"name":"apply_patch","arguments":{"input":"*** Begin Patch\\n*** End Patch"}}</tool_call>',
      'finished_successfully',
    );
  } else if (prompt.includes('Call the tool')) {
    emit('Checking.');
    emit(
      'Checking.\n<tool_call>{"name":"get_weather","arguments":{"city":"Jakarta"}}</tool_call>',
      'finished_successfully',
    );
  } else {
    emit('Hello from mock.', 'finished_successfully');
  }

  const stream = new ReadableStream({
    start(controller) {
      for (const event of events) controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });

  return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
}

async function freePort() {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('ok') });
  const port = probe.port;
  probe.stop(true);
  return port;
}

async function post(pathname, body) {
  return fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  mock = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === '/backend-anon/sentinel/chat-requirements') {
        return Response.json({ token: 'test-sentinel' });
      }
      if (url.pathname === '/backend-anon/f/conversation') {
        const body = await request.json();
        const message = body.messages?.[0];
        const prompt = (message?.content?.parts ?? []).filter((part) => typeof part === 'string').join('');
        lastPrompt = prompt;
        return conversationStream(prompt);
      }
      return new Response('not found', { status: 404 });
    },
  });

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = Bun.spawn(['bun', 'src/index.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LOG_LEVEL: 'error',
      DATA_DIR: dataDir,
      API_KEY: '',
      CHATGPT_BASE_URL: `http://127.0.0.1:${mock.port}`,
      CHATGPT_TOKEN: '',
      CHATGPT_ACCOUNT_ID: '',
      CHATGPT_ACCOUNTS: '',
      CHATGPT_SESSION_FILE: '/nonexistent/session.json',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });

  let lastError = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${base}/health`);
      if (response.ok) {
        health = await response.json();
        return;
      }
    } catch (error) {
      lastError = error;
    }
    await Bun.sleep(100);
  }

  const stderr = await new Response(server.stderr).text();
  throw new Error(`server failed to start: ${lastError?.message}\n${stderr}`);
});

afterAll(() => {
  server?.kill();
  mock?.stop(true);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('server', () => {
  test('starts in guest mode without a session', () => {
    expect(health.status).toBe('ok');
    expect(health.mode).toBe('guest');
  });

  test('lists models', async () => {
    const response = await fetch(`${base}/v1/models`);
    const json = await response.json();
    expect(response.status).toBe(200);
    expect(json.object).toBe('list');
    expect(json.data.some((model) => model.id === 'auto')).toBe(true);
  });

  test('returns tool calls and injects the tool prompt', async () => {
    const response = await post('/v1/chat/completions', {
      model: 'auto',
      messages: [{ role: 'user', content: 'Call the tool for Jakarta weather.' }],
      tools: [weatherTool],
    });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.choices[0].finish_reason).toBe('tool_calls');
    expect(json.choices[0].message.content).toBe('Checking.');

    const call = json.choices[0].message.tool_calls[0];
    expect(call.type).toBe('function');
    expect(call.function.name).toBe('get_weather');
    expect(JSON.parse(call.function.arguments)).toEqual({ city: 'Jakarta' });

    expect(lastPrompt).toContain('# Tools');
    expect(lastPrompt).toContain('get_weather');
    expect(lastPrompt).toContain('<tool_call>');
  });

  test('accepts a tool result and produces the final answer', async () => {
    const response = await post('/v1/chat/completions', {
      model: 'auto',
      messages: [
        { role: 'user', content: 'Call the tool for Jakarta weather.' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'call_abc', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Jakarta"}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_abc', content: '{"temp":31,"condition":"sunny"}' },
      ],
      tools: [weatherTool],
    });
    const json = await response.json();

    expect(json.choices[0].finish_reason).toBe('stop');
    expect(json.choices[0].message.content).toBe('It is sunny in Jakarta.');
    expect(lastPrompt).toContain('<tool_result name="get_weather" call_id="call_abc">');
  });

  test('streams tool call deltas', async () => {
    const response = await post('/v1/chat/completions', {
      model: 'auto',
      stream: true,
      messages: [{ role: 'user', content: 'Call the tool for Jakarta weather.' }],
      tools: [weatherTool],
    });
    const text = await response.text();

    expect(text).toContain('"tool_calls"');
    expect(text).toContain('"name":"get_weather"');
    expect(text).toContain('"finish_reason":"tool_calls"');
    expect(text).toContain('data: [DONE]');
  });

  test('streams plain text', async () => {
    const response = await post('/v1/chat/completions', {
      model: 'auto',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    const text = await response.text();

    expect(text).toContain('"content":"Hello from mock."');
    expect(text).toContain('"finish_reason":"stop"');
    expect(text).toContain('data: [DONE]');
  });

  test('emits custom_tool_call items from the Responses API', async () => {
    const response = await post('/v1/responses', {
      model: 'auto',
      input: 'CUSTOM patch please',
      tool_choice: 'required',
      tools: [{ type: 'custom', name: 'apply_patch', description: 'Apply a patch' }],
    });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.object).toBe('response');
    expect(json.output[0].type).toBe('custom_tool_call');
    expect(json.output[0].name).toBe('apply_patch');
    expect(json.output[0].input).toContain('*** Begin Patch');
  });

  test('remembers previous_response_id', async () => {
    const first = await (await post('/v1/responses', { model: 'auto', input: 'First question' })).json();
    const second = await (
      await post('/v1/responses', {
        model: 'auto',
        input: 'Second question',
        previous_response_id: first.id,
      })
    ).json();

    expect(second.previous_response_id).toBe(first.id);
    expect(lastPrompt).toContain('First question');
    expect(lastPrompt).toContain('Second question');
    expect(lastPrompt).toContain('[assistant]');
  });

  test('stores files and serves their content', async () => {
    const form = new FormData();
    form.set('file', new File(['hello file'], 'note.txt', { type: 'text/plain' }));
    form.set('purpose', 'assistants');

    const uploaded = await (await fetch(`${base}/v1/files`, { method: 'POST', body: form })).json();
    expect(uploaded.id.startsWith('file-')).toBe(true);
    expect(uploaded.bytes).toBe(10);

    const listed = await (await fetch(`${base}/v1/files`)).json();
    expect(listed.data.some((item) => item.id === uploaded.id)).toBe(true);

    const content = await (await fetch(`${base}/v1/files/${uploaded.id}/content`)).text();
    expect(content).toBe('hello file');

    const deleted = await (await fetch(`${base}/v1/files/${uploaded.id}`, { method: 'DELETE' })).json();
    expect(deleted.deleted).toBe(true);
  });

  test('rejects unknown routes with an OpenAI error object', async () => {
    const response = await fetch(`${base}/v1/nope`);
    const json = await response.json();
    expect(response.status).toBe(404);
    expect(json.error.type).toBe('invalid_request_error');
  });
});

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const projectRoot = path.resolve(import.meta.dir, '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-web2api-test-'));

let mock;
let server;
let base;
let health;
let lastPrompt = '';
let lastRequestBody = null;
let lastAssistantMessageId = null;
let lastConversationId = null;
const goneConversations = new Set();
let proxyA;
let proxyB;
let lan = null;
let authServer;
let authBase;
let authDataDir;

const weatherTool = {
  type: 'function',
  function: {
    name: 'get_weather',
    description: 'Get current weather',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};

function conversationStream(body, prompt) {
  const encoder = new TextEncoder();
  const conversationId = body.conversation_id ?? crypto.randomUUID();
  const messageId = crypto.randomUUID();
  lastRequestBody = body;
  lastAssistantMessageId = messageId;
  lastConversationId = conversationId;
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

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) return item.address;
    }
  }
  return null;
}

async function freePort() {
  const probe = Bun.serve({ port: 0, fetch: () => new Response('ok') });
  const port = probe.port;
  probe.stop(true);
  return port;
}

function createCountingProxy() {
  const sockets = new Set();
  const state = { hits: 0, paths: [] };

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => {});

    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const separator = buffer.indexOf('\r\n\r\n');
      if (separator === -1) return;

      client.pause();
      client.off('data', onData);

      const head = buffer.subarray(0, separator).toString('latin1');
      const rest = buffer.subarray(separator + 4);
      const [requestLine, ...headerLines] = head.split('\r\n');
      const [method, target, version] = requestLine.split(' ');
      state.hits += 1;

      if (method === 'CONNECT') {
        const [host, port] = target.split(':');
        const upstream = net.connect(Number(port), host, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (rest.length) upstream.write(rest);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on('error', () => client.destroy());
        return;
      }

      let url;
      try {
        url = new URL(target);
      } catch {
        client.destroy();
        return;
      }
      state.paths.push(url.pathname);

      const upstream = net.connect(Number(url.port || 80), url.hostname, () => {
        const rewritten = `${method} ${url.pathname}${url.search} ${version}\r\n${headerLines.join('\r\n')}\r\n\r\n`;
        upstream.write(Buffer.concat([Buffer.from(rewritten, 'latin1'), rest]));
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
    };

    client.on('data', onData);
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        state,
        stop() {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    });
  });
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
    hostname: '0.0.0.0',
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
        if (goneConversations.has(body.conversation_id)) {
          return Response.json({ detail: { code: 'conversation_not_found' } }, { status: 404 });
        }
        return conversationStream(body, prompt);
      }
      return new Response('not found', { status: 404 });
    },
  });

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  lan = lanAddress();
  proxyA = await createCountingProxy();
  proxyB = await createCountingProxy();
  server = Bun.spawn(['bun', 'src/index.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LOG_LEVEL: 'error',
      DATA_DIR: dataDir,
      API_KEY: '',
      CHATGPT_BASE_URL: `http://${lan ?? '127.0.0.1'}:${mock.port}`,
      CHATGPT_TOKEN: '',
      CHATGPT_ACCOUNT_ID: '',
      CHATGPT_ACCOUNTS: '',
      CHATGPT_SESSION_FILE: '/nonexistent/session.json',
      CHATGPT_PROXIES: `http://127.0.0.1:${proxyA.port}\nhttp://127.0.0.1:${proxyB.port}`,
      PROXY_STRATEGY: 'round-robin',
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

async function waitForHealth(url) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
    } catch {
      /* retry */
    }
    await Bun.sleep(100);
  }
  throw new Error(`server did not become healthy: ${url}`);
}

beforeAll(async () => {
  authDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-web2api-auth-'));
  const authPort = await freePort();
  authBase = `http://127.0.0.1:${authPort}`;
  authServer = Bun.spawn(['bun', 'src/index.mjs'], {
    cwd: projectRoot,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(authPort),
      LOG_LEVEL: 'error',
      DATA_DIR: authDataDir,
      API_KEY: 'secret-key',
      CHATGPT_BASE_URL: `http://${lan ?? '127.0.0.1'}:${mock.port}`,
      CHATGPT_TOKEN: '',
      CHATGPT_ACCOUNT_ID: '',
      CHATGPT_ACCOUNTS: '',
      CHATGPT_SESSION_FILE: '/nonexistent/session.json',
      CHATGPT_PROXIES: '',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  await waitForHealth(`${authBase}/health`);
});

afterAll(() => {
  server?.kill();
  authServer?.kill();
  mock?.stop(true);
  proxyA?.stop();
  proxyB?.stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
  if (authDataDir) fs.rmSync(authDataDir, { recursive: true, force: true });
});

describe('server', () => {
  test('starts in guest mode without a session', () => {
    expect(health.status).toBe('ok');
    expect(health.mode).toBe('guest');
    expect(health.outbound).toBe('proxy');
    expect(health.proxies).toBe(2);
  });

  test('reports the proxy pool', async () => {
    const json = await (await fetch(`${base}/v1/proxies`)).json();
    expect(json.object).toBe('list');
    expect(json.strategy).toBe('round-robin');
    expect(json.data).toHaveLength(2);
  });

  test('round-robins upstream traffic across proxies', async () => {
    if (!lan) return;
    const before = [proxyA.state.hits, proxyB.state.hits];
    await post('/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: 'proxy one' }] });
    await post('/v1/chat/completions', { model: 'auto', messages: [{ role: 'user', content: 'proxy two' }] });
    const deltaA = proxyA.state.hits - before[0];
    const deltaB = proxyB.state.hits - before[1];
    // Bun may keep-alive the proxy connection, so count connections rather than requests
    expect(deltaA).toBeGreaterThanOrEqual(1);
    expect(deltaB).toBeGreaterThanOrEqual(1);
  });

  test('lists models', async () => {
    const response = await fetch(`${base}/v1/models`);
    const json = await response.json();
    expect(response.status).toBe(200);
    expect(json.object).toBe('list');
    expect(json.data.some((model) => model.id === 'auto')).toBe(true);
    expect(json.data.some((model) => model.id === 'gpt-6-2')).toBe(true);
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

  test('only reflects localhost origins by default', async () => {
    const evil = await fetch(`${base}/health`, { headers: { origin: 'https://evil.example' } });
    expect(evil.headers.get('access-control-allow-origin')).toBeNull();

    const local = await fetch(`${base}/health`, { headers: { origin: 'http://localhost:3000' } });
    expect(local.headers.get('access-control-allow-origin')).toBe('http://localhost:3000');
  });

  test('requires the API key on inference endpoints', async () => {
    const response = await fetch(`${authBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(401);
    const json = await response.json();
    expect(json.error.type).toBe('authentication_error');
  });

  test('accepts the configured API key', async () => {
    const response = await fetch(`${authBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret-key' },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(response.status).toBe(200);
  });

  test('protects responses and proxy metadata', async () => {
    const responses = await fetch(`${authBase}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'auto', input: 'hi' }),
    });
    expect(responses.status).toBe(401);

    const proxies = await fetch(`${authBase}/v1/proxies`);
    expect(proxies.status).toBe(401);
  });

  test('reuses the upstream conversation for the same thread', async () => {
    const first = 'reuse-thread-first';
    const firstResponse = await (
      await post('/v1/chat/completions', {
        model: 'auto',
        messages: [{ role: 'user', content: first }],
      })
    ).json();
    const conversationId = lastConversationId;
    const parentId = lastAssistantMessageId;

    const secondResponse = await (
      await post('/v1/chat/completions', {
        model: 'auto',
        messages: [
          { role: 'user', content: first },
          { role: 'assistant', content: firstResponse.choices[0].message.content },
          { role: 'user', content: 'reuse-thread-second' },
        ],
      })
    ).json();

    expect(secondResponse.choices[0].message.content).toBe('Hello from mock.');
    expect(lastRequestBody.conversation_id).toBe(conversationId);
    expect(lastRequestBody.parent_message_id).toBe(parentId);
    expect(lastPrompt).toBe('reuse-thread-second');
  });

  test('brings the tools along with the next message of the same thread', async () => {
    const messages = [{ role: 'user', content: 'tools-thread-first' }];
    const first = await (await post('/v1/chat/completions', { model: 'auto', tools: [weatherTool], messages })).json();
    const conversationId = lastConversationId;
    messages.push(first.choices[0].message, { role: 'user', content: 'tools-thread-second' });
    await (await post('/v1/chat/completions', { model: 'auto', tools: [weatherTool], messages })).json();

    expect(lastRequestBody.conversation_id).toBe(conversationId);
    expect(lastPrompt).toContain('get_weather');
    expect(lastPrompt).toContain('tools-thread-second');
    expect(lastPrompt).not.toContain('tools-thread-first');
  });

  describe('a conversation the client names', () => {
    const systemFor = (id, rules = 'Rules') => ({ role: 'system', content: `${rules}\n\n<conversation_id>${id}</conversation_id>` });
    const ask = async (messages, extra = {}) =>
      (await post('/v1/chat/completions', { model: 'auto', tools: [weatherTool], messages, ...extra })).json();

    test('stays one conversation when its history changes', async () => {
      const id = 'ses_e2e_changing_history';
      const question = { role: 'user', content: 'Call the tool' };
      const { choices } = await ask([systemFor(id), question]);
      const conversationId = lastConversationId;
      expect(lastRequestBody.conversation_id).toBeNull();
      expect(lastPrompt).not.toContain('conversation_id');

      const call = choices[0].message;
      const result = (content) => ({ role: 'tool', tool_call_id: call.tool_calls[0].id, content });
      const answer = (await ask([systemFor(id), question, call, result('pending')])).choices[0].message;
      expect(lastRequestBody.conversation_id).toBe(conversationId);
      expect(lastPrompt).not.toContain('Rules');

      const parentId = lastAssistantMessageId;
      await ask([systemFor(id, 'New rules'), question, call, result('saved'), answer, { role: 'user', content: 'next question' }]);
      expect(lastRequestBody.conversation_id).toBe(conversationId);
      expect(lastRequestBody.parent_message_id).toBe(parentId);
      for (const part of ['New rules', 'get_weather', 'saved', 'next question']) expect(lastPrompt).toContain(part);
      expect(lastPrompt).not.toContain('Call the tool');
    });

    test('starts over with the whole history when ChatGPT lost it', async () => {
      const id = 'ses_e2e_lost_conversation';
      const question = { role: 'user', content: 'before it was lost' };
      const answer = (await ask([systemFor(id), question])).choices[0].message;
      const lost = lastConversationId;
      goneConversations.add(lost);

      const messages = [systemFor(id), question, answer, { role: 'user', content: 'after it was lost' }];
      const response = await post('/v1/chat/completions', { model: 'auto', messages, stream: true });
      expect(await response.text()).toContain('Hello from mock.');
      expect(lastRequestBody.conversation_id).toBeNull();
      expect(lastPrompt).toContain('before it was lost');
      expect(lastConversationId).not.toBe(lost);
    });

    test('is kept on disk without its text', () => {
      const saved = fs.readFileSync(path.join(dataDir, 'conversations.json'), 'utf8');
      expect(Object.keys(JSON.parse(saved)).length).toBe(2);
      expect(saved).not.toContain('ses_e2e_lost_conversation');
      expect(saved).not.toContain('before it was lost');
    });
  });

  test('rejects unknown routes with an OpenAI error object', async () => {
    const response = await fetch(`${base}/v1/nope`);
    const json = await response.json();
    expect(response.status).toBe(404);
    expect(json.error.type).toBe('invalid_request_error');
  });
});

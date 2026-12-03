import { Elysia } from 'elysia';
import { readJson, createSSE, sseResponse, HttpError } from '../lib/http.mjs';
import { chatUsage, randomId } from '../lib/usage.mjs';
import { authenticate } from '../lib/auth.mjs';
import { prepareTurn, executeTurn, executeWithForcedRetry } from '../openai/service.mjs';
import { threadKey, matchConversation, fingerprintMessage } from '../openai/conversations.mjs';

const FINGERPRINT = 'fp_chatgpt_web2api';

function chatChunk(meta, delta, finishReason = null) {
  return {
    id: meta.id,
    object: 'chat.completion.chunk',
    created: meta.created,
    model: meta.model,
    system_fingerprint: FINGERPRINT,
    choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
  };
}

class ChatStreamWriter {
  constructor(sse, meta) {
    this.sse = sse;
    this.meta = meta;
  }

  start() {
    this.sse.data(chatChunk(this.meta, { role: 'assistant', content: '' }));
  }

  text(delta) {
    this.sse.data(chatChunk(this.meta, { content: delta }));
  }

  reasoning(delta) {
    this.sse.data(chatChunk(this.meta, { reasoning_content: delta }));
  }

  toolCall(call, index) {
    this.sse.data(
      chatChunk(this.meta, {
        tool_calls: [
          {
            index,
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: '' },
          },
        ],
      }),
    );
    const args = call.arguments ?? '{}';
    for (let offset = 0; offset < args.length; offset += 512) {
      this.sse.data(
        chatChunk(this.meta, {
          tool_calls: [{ index, function: { arguments: args.slice(offset, offset + 512) } }],
        }),
      );
    }
  }

  finish(reason, usage, includeUsage, annotations = []) {
    if (annotations.length) {
      this.sse.data(chatChunk(this.meta, { annotations }));
    }
    this.sse.data(chatChunk(this.meta, {}, reason));
    if (includeUsage && usage) {
      this.sse.data({
        id: this.meta.id,
        object: 'chat.completion.chunk',
        created: this.meta.created,
        model: this.meta.model,
        system_fingerprint: FINGERPRINT,
        choices: [],
        usage,
      });
    }
    this.sse.done();
    this.sse.close();
  }

  fail(error) {
    this.sse.data({
      error: {
        message: error.message,
        type: error.type ?? 'server_error',
        param: error.param ?? null,
        code: error.code ?? 'internal_error',
      },
    });
    this.sse.close();
  }
}

function normalizeToolChoice(body) {
  let choice = body.tool_choice;
  if (choice == null && body.function_call != null) {
    const legacy = body.function_call;
    choice = typeof legacy === 'string' ? legacy : legacy?.name ? { type: 'function', function: { name: legacy.name } } : 'auto';
  }
  if (choice && typeof choice === 'object' && choice.type === 'function' && !choice.function && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return choice ?? 'auto';
}

function parseStop(stop) {
  if (stop == null) return [];
  if (Array.isArray(stop)) return stop.filter((value) => typeof value === 'string' && value);
  if (typeof stop === 'string') return [stop];
  return [];
}

function validateMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new HttpError('`messages` must be a non-empty array', { status: 400, param: 'messages', code: 'invalid_messages' });
  }
  for (const [index, message] of messages.entries()) {
    if (!message || typeof message !== 'object') {
      throw new HttpError(`messages[${index}] must be an object`, { status: 400, param: `messages[${index}]` });
    }
    if (typeof message.role !== 'string') {
      throw new HttpError(`messages[${index}].role is required`, { status: 400, param: `messages[${index}].role` });
    }
  }
}

function assistantHistoryMessage(result) {
  return {
    role: 'assistant',
    content: result.text || null,
    ...(result.calls.length
      ? {
          tool_calls: result.calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
        }
      : {}),
  };
}

function rememberConversation(ctx, key, messages, result, reuse) {
  if (!key || !ctx.config.conversationReuse) return;
  if (!result.conversationId || !result.parentMessageId) return;
  const assistant = assistantHistoryMessage(result);
  ctx.conversations.set(key, {
    conversationId: result.conversationId,
    parentMessageId: result.parentMessageId,
    hashes: [...messages, assistant].map(fingerprintMessage),
  });
  ctx.log?.info?.(`conversation ${reuse ? 'reuse' : 'new'} key=${key.slice(0, 8)} id=${result.conversationId}`);
}

function buildChatResponse(result, meta, prompt, model) {
  const finishReason = result.calls.length ? 'tool_calls' : 'stop';
  const toolCalls = result.calls.map((call) => ({
    id: call.id,
    type: 'function',
    function: { name: call.name, arguments: call.arguments },
  }));

  const annotations = (result.sources ?? []).map((url) => ({
    type: 'url_citation',
    url_citation: { url, title: url, start_index: 0, end_index: 0 },
  }));

  const message = {
    role: 'assistant',
    content: result.text || (toolCalls.length ? null : ''),
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
    ...(result.reasoning ? { reasoning_content: result.reasoning } : {}),
    refusal: null,
    annotations,
  };

  return {
    id: meta.id,
    object: 'chat.completion',
    created: meta.created,
    model,
    system_fingerprint: FINGERPRINT,
    choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason }],
    usage: chatUsage(prompt, `${result.text}${result.reasoning}`),
  };
}

export function chatRoutes(ctx) {
  return new Elysia({ name: 'chat-routes', prefix: '/v1' })
    .post(
      '/chat/completions',
      async ({ request, set }) => {
        authenticate(ctx, request);
        const body = await readJson(request, ctx.config.maxBodyBytes);
        validateMessages(body.messages);

        const threadUser =
          body.user ?? body.metadata?.session_id ?? request.headers.get('x-session-id') ?? '';
        const key = ctx.config.conversationReuse
          ? threadKey(body.messages, { user: String(threadUser || '') })
          : null;
        const entry = key ? ctx.conversations.get(key) : null;
        const match = entry ? matchConversation(entry, body.messages) : null;

        const prepared = prepareTurn(ctx, {
          messages: body.messages,
          model: body.model,
          tools: body.tools,
          legacyFunctions: body.functions,
          toolChoice: normalizeToolChoice(body),
          parallelToolCalls: body.parallel_tool_calls !== false,
          responseFormat: body.response_format ?? null,
          stop: parseStop(body.stop),
          reasoningEffort: body.reasoning_effort,
          thinkingEffort: body.thinking_effort,
          deltaMessages: match?.delta ?? null,
        });

        const reuse = Boolean(match?.delta && prepared.usedDelta);
        const conversationId = reuse ? entry.conversationId : null;
        const parentMessageId = reuse ? entry.parentMessageId : null;

        const id = `chatcmpl-${randomId(12)}`;
        const created = Math.floor(Date.now() / 1000);
        const meta = { id, created, model: prepared.model };
        set.headers['x-request-id'] = id;

        if (body.stream === true) {
          const controller = new AbortController();
          const sse = createSSE(() => controller.abort());
          const writer = new ChatStreamWriter(sse, meta);
          const includeUsage = body.stream_options?.include_usage === true;

          writer.start();

          const onAbort = () => controller.abort();
          request.signal.addEventListener('abort', onAbort, { once: true });

          void (async () => {
            try {
              const result = await executeTurn(ctx, prepared, {
                signal: controller.signal,
                conversationId,
                parentMessageId,
                onText: (delta) => writer.text(delta),
                onReasoning: (delta) => writer.reasoning(delta),
                onToolCall: (call, index) => writer.toolCall(call, index),
              });
              rememberConversation(ctx, key, body.messages, result, reuse);
              writer.finish(
                result.calls.length ? 'tool_calls' : 'stop',
                chatUsage(prepared.prompt, `${result.text}${result.reasoning}`),
                includeUsage,
                (result.sources ?? []).map((url) => ({
                  type: 'url_citation',
                  url_citation: { url, title: url, start_index: 0, end_index: 0 },
                })),
              );
            } catch (error) {
              writer.fail(error);
            } finally {
              request.signal.removeEventListener('abort', onAbort);
            }
          })();

          return sseResponse(sse);
        }

        const result = await executeWithForcedRetry(ctx, prepared, {
          signal: request.signal,
          conversationId,
          parentMessageId,
        });
        rememberConversation(ctx, key, body.messages, result, reuse);
        return buildChatResponse(result, meta, prepared.prompt, prepared.model);
      },
      {
        parse: 'none',
        detail: { tags: ['Chat'], summary: 'Create a chat completion' },
      },
    )
    .post(
      '/completions',
      async ({ request, set }) => {
        authenticate(ctx, request);
        const body = await readJson(request, ctx.config.maxBodyBytes);
        const prompt = Array.isArray(body.prompt) ? body.prompt : [body.prompt ?? ''];
        if (!prompt.length) throw new HttpError('`prompt` is required', { status: 400, param: 'prompt' });

        const messages = prompt.map((value) => ({
          role: 'user',
          content: Array.isArray(value) ? value.join('') : String(value ?? ''),
        }));

        const prepared = prepareTurn(ctx, {
          messages,
          model: body.model,
          tools: body.tools,
          legacyFunctions: body.functions,
          toolChoice: normalizeToolChoice(body),
          parallelToolCalls: body.parallel_tool_calls !== false,
          responseFormat: body.response_format ?? null,
          stop: parseStop(body.stop),
          reasoningEffort: body.reasoning_effort,
          thinkingEffort: body.thinking_effort,
        });

        const id = `cmpl-${randomId(12)}`;
        const created = Math.floor(Date.now() / 1000);
        set.headers['x-request-id'] = id;

        if (body.stream === true) {
          const controller = new AbortController();
          const sse = createSSE(() => controller.abort());
          const meta = { id, created, model: prepared.model };
          const send = (text, finishReason = null) => {
            sse.data({
              id,
              object: 'text_completion',
              created,
              model: prepared.model,
              choices: [{ index: 0, text, logprobs: null, finish_reason: finishReason }],
            });
          };
          send('');
          const onAbort = () => controller.abort();
          request.signal.addEventListener('abort', onAbort, { once: true });
          void (async () => {
            try {
              const result = await executeTurn(ctx, prepared, {
                signal: controller.signal,
                onText: (delta) => {
                  if (delta) send(delta);
                },
              });
              send('', result.calls.length ? 'tool_calls' : 'stop');
              sse.done();
              sse.close();
            } catch (error) {
              sse.data({ error: { message: error.message, type: error.type, code: error.code } });
              sse.close();
            } finally {
              request.signal.removeEventListener('abort', onAbort);
            }
          })();
          return sseResponse(sse);
        }

        const result = await executeWithForcedRetry(ctx, prepared, { signal: request.signal });
        const usage = chatUsage(prepared.prompt, result.text);
        return {
          id,
          object: 'text_completion',
          created,
          model: prepared.model,
          choices: [
            {
              index: 0,
              text: result.text,
              logprobs: null,
              finish_reason: result.calls.length ? 'tool_calls' : 'stop',
            },
          ],
          usage: {
            prompt_tokens: usage.prompt_tokens,
            completion_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
          },
        };
      },
      {
        parse: 'none',
        detail: { tags: ['Chat'], summary: 'Legacy text completion' },
      },
    );
}

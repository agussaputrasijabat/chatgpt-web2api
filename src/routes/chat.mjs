import { Elysia } from 'elysia';
import { readJson, createSSE, sseResponse, HttpError } from '../lib/http.mjs';
import { chatUsage, randomId } from '../lib/usage.mjs';
import { authenticate } from '../lib/auth.mjs';
import { prepareTurn, executeTurn, executeWithForcedRetry } from '../openai/service.mjs';
import { ConversationLostError } from '../openai/completion.mjs';
import { threadKey, matchConversation, fingerprintMessage } from '../openai/conversations.mjs';
import { rememberAnswer, resumeSession, sessionKey, takeConversationId } from '../openai/sessions.mjs';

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

/**
 * What this request continues in ChatGPT, if anything. Clients that name their conversation stay in
 * it. For the others it is recognised by a history that starts exactly like the last request.
 */
function openThread(ctx, messages, { id, apiKey, user }) {
  if (!ctx.config.conversationReuse) return { key: '', resume: null, remember() {} };

  if (id) {
    const key = sessionKey(id, apiKey);
    const entry = ctx.sessions.get(key);
    const resume = entry ? resumeSession(entry, messages) : null;
    return {
      key,
      resume: resume && { ...resume, repeatInstructions: true },
      remember: (answer, target) => ctx.sessions.set(key, rememberAnswer(ctx.sessions.get(key), messages, answer, target)),
    };
  }

  const key = threadKey(messages, { user });
  const entry = ctx.conversations.get(key);
  const match = entry ? matchConversation(entry, messages) : null;
  return {
    key,
    resume: match && {
      conversationId: entry.conversationId,
      parentMessageId: entry.parentMessageId,
      accountId: entry.accountId,
      delta: match.delta,
    },
    remember: (answer, target) =>
      ctx.conversations.set(key, { ...target, hashes: [...messages, answer].map(fingerprintMessage) }),
  };
}

/** Only the new part when the thread can be continued, otherwise the whole history. */
function planTurn(ctx, { resume }, request) {
  const prepared = prepareTurn(ctx, {
    ...request,
    deltaMessages: resume?.delta ?? null,
    updatedResults: resume?.updates,
    repeatInstructions: resume?.repeatInstructions,
  });
  return {
    prepared,
    target:
      resume && prepared.usedDelta
        ? {
            conversationId: resume.conversationId,
            parentMessageId: resume.parentMessageId,
            conversationAccountId: resume.accountId ?? null,
          }
        : null,
  };
}

/** Falls back to a new conversation with the whole history when ChatGPT lost the old one. */
async function runTurn(ctx, thread, request, plan, execute) {
  let { prepared, target } = plan;
  let result;
  try {
    result = await execute(prepared, target ?? {});
  } catch (error) {
    if (!(error instanceof ConversationLostError)) throw error;
    ctx.log?.warn?.(`conversation lost key=${thread.key.slice(0, 8)} id=${target.conversationId}; starting a new one`);
    target = null;
    prepared = prepareTurn(ctx, request);
    result = await execute(prepared, {});
  }

  if (thread.key && result.conversationId && result.parentMessageId) {
    thread.remember(assistantHistoryMessage(result), {
      conversationId: result.conversationId,
      parentMessageId: result.parentMessageId,
      accountId: result.account?.id ?? null,
    });
    ctx.log?.info?.(`conversation ${target ? 'reuse' : 'new'} key=${thread.key.slice(0, 8)} id=${result.conversationId}`);
  }
  return { result, usage: chatUsage(prepared.prompt, `${result.text}${result.reasoning}`) };
}

function buildChatResponse(result, meta, usage) {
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
    model: meta.model,
    system_fingerprint: FINGERPRINT,
    choices: [{ index: 0, message, logprobs: null, finish_reason: finishReason }],
    usage,
  };
}

export function chatRoutes(ctx) {
  return new Elysia({ name: 'chat-routes', prefix: '/v1' })
    .post(
      '/chat/completions',
      async ({ request, set }) => {
        const apiKey = authenticate(ctx, request);
        const body = await readJson(request, ctx.config.maxBodyBytes);
        validateMessages(body.messages);

        const { id: conversationId, messages } = takeConversationId(body.messages);
        const thread = openThread(ctx, messages, {
          id: conversationId,
          apiKey,
          user: String(body.user ?? body.metadata?.session_id ?? request.headers.get('x-session-id') ?? ''),
        });
        const turn = {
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
        };
        const plan = planTurn(ctx, thread, turn);

        const id = `chatcmpl-${randomId(12)}`;
        const created = Math.floor(Date.now() / 1000);
        const meta = { id, created, model: plan.prepared.model };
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
              const { result, usage } = await runTurn(ctx, thread, turn, plan, (prepared, target) =>
                executeTurn(ctx, prepared, {
                  ...target,
                  signal: controller.signal,
                  onText: (delta) => writer.text(delta),
                  onReasoning: (delta) => writer.reasoning(delta),
                  onToolCall: (call, index) => writer.toolCall(call, index),
                }),
              );
              writer.finish(
                result.calls.length ? 'tool_calls' : 'stop',
                usage,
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

        const { result, usage } = await runTurn(ctx, thread, turn, plan, (prepared, target) =>
          executeWithForcedRetry(ctx, prepared, { ...target, signal: request.signal }),
        );
        return buildChatResponse(result, meta, usage);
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

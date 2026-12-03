import { Elysia } from 'elysia';
import { readJson, createSSE, sseResponse, HttpError } from '../lib/http.mjs';
import { responsesUsage, randomId } from '../lib/usage.mjs';
import { prepareTurn, executeTurn, executeWithForcedRetry } from '../openai/service.mjs';
import { authenticate } from '../lib/auth.mjs';

function id(prefix, bytes = 12) {
  return `${prefix}_${randomId(bytes)}`;
}

function customInput(argumentsText) {
  try {
    const parsed = JSON.parse(argumentsText);
    if (typeof parsed?.input === 'string') return parsed.input;
    if (typeof parsed === 'string') return parsed;
  } catch {
    /* fall through */
  }
  return argumentsText ?? '';
}

function normalizeInput(body) {
  const messages = [];
  if (typeof body.instructions === 'string' && body.instructions.trim()) {
    messages.push({ role: 'system', content: body.instructions });
  }

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
    return messages;
  }
  if (!Array.isArray(input)) return messages;

  for (const item of input) {
    if (typeof item === 'string') {
      messages.push({ role: 'user', content: item });
      continue;
    }
    if (!item || typeof item !== 'object') continue;

    if (item.type === 'message' || (!item.type && item.role)) {
      messages.push({ role: item.role ?? 'user', content: item.content ?? item.text ?? '' });
      continue;
    }

    if (item.type === 'input_text') {
      messages.push({ role: 'user', content: item.text ?? '' });
      continue;
    }

    if (item.type === 'input_image') {
      const url = typeof item.image_url === 'string' ? item.image_url : item.image_url?.url;
      if (url) messages.push({ role: 'user', content: [{ type: 'image_url', image_url: { url } }] });
      continue;
    }

    if (item.type === 'function_call') {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: item.call_id ?? item.id,
            type: 'function',
            function: { name: item.name, arguments: item.arguments ?? '{}' },
          },
        ],
      });
      continue;
    }

    if (item.type === 'custom_tool_call') {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: item.call_id ?? item.id,
            type: 'function',
            function: { name: item.name, arguments: JSON.stringify({ input: item.input ?? '' }) },
          },
        ],
      });
      continue;
    }

    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      messages.push({
        role: 'tool',
        tool_call_id: item.call_id,
        content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output),
      });
    }
  }

  return messages;
}

function mergeWithPrevious(previous, incoming) {
  if (!previous) return incoming;
  const incomingSystem = incoming.filter((message) => message.role === 'system');
  const previousSystem = previous.filter((message) => message.role === 'system');
  const incomingRest = incoming.filter((message) => message.role !== 'system');
  const previousRest = previous.filter((message) => message.role !== 'system');
  return [...(incomingSystem.length ? incomingSystem : previousSystem), ...previousRest, ...incomingRest];
}

function outputItems(result, prepared) {
  const annotations = (result.sources ?? []).map((url) => ({
    type: 'url_citation',
    url,
    title: url,
    start_index: 0,
    end_index: 0,
  }));

  const items = [];
  if (result.text) {
    items.push({
      type: 'message',
      id: id('msg'),
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: result.text, annotations }],
    });
  }
  for (const call of result.calls) {
    if (prepared.customNames.has(call.name)) {
      items.push({
        type: 'custom_tool_call',
        id: id('ctc'),
        call_id: call.id,
        name: call.name,
        input: customInput(call.arguments),
        status: 'completed',
      });
    } else {
      items.push({
        type: 'function_call',
        id: id('fc'),
        call_id: call.id,
        name: call.name,
        arguments: call.arguments,
        status: 'completed',
      });
    }
  }
  return items;
}

function responseEnvelope({ responseId, createdAt, body, prepared, model, status, output, usage }) {
  return {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status,
    error: null,
    incomplete_details: null,
    instructions: body.instructions ?? null,
    max_output_tokens: body.max_output_tokens ?? null,
    model,
    output,
    parallel_tool_calls: prepared.parallelToolCalls,
    previous_response_id: body.previous_response_id ?? null,
    reasoning: { effort: body.reasoning?.effort ?? null, summary: null },
    store: body.store !== false,
    temperature: body.temperature ?? null,
    text: body.text ?? { format: { type: 'text' } },
    tool_choice: body.tool_choice ?? 'auto',
    tools: body.tools ?? [],
    top_p: body.top_p ?? null,
    truncation: body.truncation ?? 'disabled',
    usage,
    user: body.user ?? null,
    metadata: body.metadata ?? {},
  };
}

class ResponseStreamWriter {
  constructor(sse, { responseId, createdAt, body, prepared, model }) {
    this.sse = sse;
    this.sequence = 0;
    this.output = [];
    this.pendingMessage = null;
    this.prepared = prepared;
    this.annotations = [];
    this.base = responseEnvelope({
      responseId,
      createdAt,
      body,
      prepared,
      model,
      status: 'in_progress',
      output: [],
      usage: null,
    });
  }

  emit(type, data) {
    this.sse.event(type, { type, sequence_number: this.sequence, ...data });
    this.sequence += 1;
  }

  start() {
    this.emit('response.created', { response: { ...this.base, status: 'in_progress' } });
    this.emit('response.in_progress', { response: { ...this.base, status: 'in_progress' } });
  }

  ensureMessage() {
    if (this.pendingMessage) return;
    const item = {
      type: 'message',
      id: id('msg'),
      status: 'in_progress',
      role: 'assistant',
      content: [],
    };
    const index = this.output.push(item) - 1;
    this.pendingMessage = { index, id: item.id, text: '' };
    this.emit('response.output_item.added', { output_index: index, item });
    this.emit('response.content_part.added', {
      item_id: item.id,
      output_index: index,
      content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  }

  text(delta) {
    this.ensureMessage();
    this.pendingMessage.text += delta;
    this.emit('response.output_text.delta', {
      item_id: this.pendingMessage.id,
      output_index: this.pendingMessage.index,
      content_index: 0,
      delta,
    });
  }

  finalizeMessage() {
    const pending = this.pendingMessage;
    if (!pending) return;
    this.pendingMessage = null;
    const part = { type: 'output_text', text: pending.text, annotations: this.annotations };
    const item = { ...this.output[pending.index], status: 'completed', content: [part] };
    this.output[pending.index] = item;
    this.emit('response.output_text.done', {
      item_id: item.id,
      output_index: pending.index,
      content_index: 0,
      text: pending.text,
    });
    this.emit('response.content_part.done', {
      item_id: item.id,
      output_index: pending.index,
      content_index: 0,
      part,
    });
    this.emit('response.output_item.done', { output_index: pending.index, item });
  }

  toolCall(call) {
    this.finalizeMessage();
    const custom = this.prepared.customNames.has(call.name);
    const item = custom
      ? { type: 'custom_tool_call', id: id('ctc'), call_id: call.id, name: call.name, input: '', status: 'in_progress' }
      : {
          type: 'function_call',
          id: id('fc'),
          call_id: call.id,
          name: call.name,
          arguments: '',
          status: 'in_progress',
        };

    const index = this.output.push(item) - 1;
    this.emit('response.output_item.added', { output_index: index, item });

    if (custom) {
      const input = customInput(call.arguments);
      for (let offset = 0; offset < input.length; offset += 512) {
        this.emit('response.custom_tool_call_input.delta', {
          item_id: item.id,
          output_index: index,
          delta: input.slice(offset, offset + 512),
        });
      }
      this.emit('response.custom_tool_call_input.done', {
        item_id: item.id,
        output_index: index,
        input,
      });
      item.input = input;
    } else {
      const args = call.arguments ?? '{}';
      for (let offset = 0; offset < args.length; offset += 512) {
        this.emit('response.function_call_arguments.delta', {
          item_id: item.id,
          output_index: index,
          delta: args.slice(offset, offset + 512),
        });
      }
      this.emit('response.function_call_arguments.done', {
        item_id: item.id,
        output_index: index,
        arguments: args,
      });
      item.arguments = args;
    }

    item.status = 'completed';
    this.output[index] = item;
    this.emit('response.output_item.done', { output_index: index, item });
  }

  complete(usage, sources = []) {
    this.annotations = sources.map((url) => ({
      type: 'url_citation',
      url,
      title: url,
      start_index: 0,
      end_index: 0,
    }));
    this.finalizeMessage();
    this.emit('response.completed', {
      response: { ...this.base, status: 'completed', output: this.output, usage },
    });
    this.sse.close();
  }

  fail(error) {
    this.finalizeMessage();
    this.emit('response.failed', {
      response: {
        ...this.base,
        status: 'failed',
        error: { message: error.message, type: error.type, code: error.code },
      },
    });
    this.sse.close();
  }
}

export function responsesRoutes(ctx) {
  return new Elysia({ name: 'responses-routes', prefix: '/v1' }).post(
    '/responses',
    async ({ request, set }) => {
      authenticate(ctx, request);
      const body = await readJson(request, ctx.config.maxBodyBytes);
      if (body.input == null) {
        throw new HttpError('`input` is required', { status: 400, param: 'input', code: 'invalid_input' });
      }

      let previous = null;
      if (body.previous_response_id) {
        previous = ctx.responseStore.get(body.previous_response_id);
        if (!previous) {
          throw new HttpError('Unknown previous_response_id', {
            status: 404,
            param: 'previous_response_id',
            code: 'previous_response_not_found',
          });
        }
      }

      const messages = mergeWithPrevious(previous?.messages ?? null, normalizeInput(body));

      let responseFormat = null;
      const format = body.text?.format;
      if (format?.type === 'json_object') responseFormat = { type: 'json_object' };
      if (format?.type === 'json_schema') {
        responseFormat = {
          type: 'json_schema',
          json_schema: { name: format.name ?? 'response', schema: format.schema ?? {}, strict: format.strict ?? null },
        };
      }

      const prepared = prepareTurn(ctx, {
        messages,
        model: body.model,
        tools: body.tools,
        toolChoice: body.tool_choice ?? 'auto',
        parallelToolCalls: body.parallel_tool_calls !== false,
        responseFormat,
        stop: [],
        reasoningEffort: body.reasoning?.effort,
        thinkingEffort: body.thinking_effort,
      });

      const responseId = id('resp', 24);
      const createdAt = Math.floor(Date.now() / 1000);
      set.headers['x-request-id'] = responseId;

      const persist = (result) => {
        if (body.store === false) return;
        const assistant = {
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
        ctx.responseStore.set(responseId, { messages: [...messages, assistant], created_at: createdAt });
        while (ctx.responseStore.size > 500) {
          const oldest = ctx.responseStore.keys().next().value;
          ctx.responseStore.delete(oldest);
        }
      };

      if (body.stream === true) {
        const controller = new AbortController();
        const sse = createSSE(() => controller.abort());
        const writer = new ResponseStreamWriter(sse, {
          responseId,
          createdAt,
          body,
          prepared,
          model: prepared.model,
        });
        writer.start();

        const onAbort = () => controller.abort();
        request.signal.addEventListener('abort', onAbort, { once: true });

        void (async () => {
          try {
            const result = await executeTurn(ctx, prepared, {
              signal: controller.signal,
              onText: (delta) => writer.text(delta),
              onToolCall: (call) => writer.toolCall(call),
            });
            persist(result);
            writer.complete(responsesUsage(prepared.prompt, `${result.text}${result.reasoning}`), result.sources);
          } catch (error) {
            writer.fail(error);
          } finally {
            request.signal.removeEventListener('abort', onAbort);
          }
        })();

        return sseResponse(sse);
      }

      const result = await executeWithForcedRetry(ctx, prepared, { signal: request.signal });
      persist(result);
      const usage = responsesUsage(prepared.prompt, `${result.text}${result.reasoning}`);
      return responseEnvelope({
        responseId,
        createdAt,
        body,
        prepared,
        model: prepared.model,
        status: 'completed',
        output: outputItems(result, prepared),
        usage,
      });
    },
    {
      parse: 'none',
      detail: { tags: ['Responses'], summary: 'Create a response (Responses API)' },
    },
  );
}

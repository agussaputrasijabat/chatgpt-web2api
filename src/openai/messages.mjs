const MAX_IMAGES = 10;
const MAX_ATTACHMENTS = 8;

function tryParseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function argsObject(raw) {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  const parsed = tryParseJson(String(raw));
  if (parsed.ok && parsed.value && typeof parsed.value === 'object') return parsed.value;
  return { value: String(raw) };
}

function truncate(text, max) {
  const value = String(text ?? '');
  if (!max || value.length <= max) return value;
  return `${value.slice(0, max)}\n… [truncated ${value.length - max} characters]`;
}

export function normalizeRole(role) {
  if (role === 'developer') return 'system';
  if (role === 'function') return 'tool';
  return role;
}

export function contentToText(content) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (!part || typeof part !== 'object') return '';
        if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') return part.text ?? '';
        if (part.type === 'refusal') return part.refusal ?? '';
        return part.text ?? '';
      })
      .join('');
  }
  return String(content);
}

function renderUserContent(content, ctx) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content);

  const out = [];
  for (const part of content) {
    if (typeof part === 'string') {
      out.push(part);
      continue;
    }
    if (!part || typeof part !== 'object') continue;

    if (part.type === 'text' || part.type === 'input_text' || part.type === 'output_text') {
      out.push(part.text ?? '');
      continue;
    }

    if (part.type === 'image_url' || part.type === 'input_image') {
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const fileId = part.file_id;
      if (!url && !fileId) continue;
      if (ctx.images.length >= MAX_IMAGES) {
        out.push('[Image omitted: too many images]');
        continue;
      }
      ctx.imageCount += 1;
      if (url) {
        ctx.images.push({
          kind: url.startsWith('data:') ? 'data' : 'url',
          value: url,
          name: part.filename ?? `image-${ctx.imageCount}`,
        });
      } else {
        ctx.images.push({ kind: 'file_id', value: fileId, name: part.filename ?? `image-${ctx.imageCount}` });
      }
      out.push(`[Image #${ctx.imageCount}]`);
      continue;
    }

    if (part.type === 'file' || part.type === 'input_file') {
      const file = part.file ?? part;
      const fileId = file.file_id ?? part.file_id;
      const data = file.file_data ?? part.file_data;
      const url = file.file_url ?? part.file_url;
      const name = file.filename ?? part.filename ?? fileId ?? 'attached file';
      if (ctx.attachments.length >= MAX_ATTACHMENTS) {
        out.push(`[File omitted: ${name}]`);
        continue;
      }
      if (fileId) ctx.attachments.push({ kind: 'file_id', value: fileId, name });
      else if (data) ctx.attachments.push({ kind: 'data', value: data, name, mimeType: file.mime_type ?? part.mime_type });
      else if (url) ctx.attachments.push({ kind: 'url', value: url, name, mimeType: file.mime_type ?? part.mime_type });
      out.push(`[File: ${name}]`);
      continue;
    }

    if (part.type === 'refusal') out.push(part.refusal ?? '');
  }
  return out.join('');
}

function renderToolCalls(toolCalls) {
  return (toolCalls ?? [])
    .map((call) => {
      const name = call?.function?.name ?? call?.name ?? 'unknown_tool';
      const args = call?.function?.arguments ?? call?.arguments ?? '{}';
      return `<tool_call>${JSON.stringify({ name, arguments: argsObject(args) })}</tool_call>`;
    })
    .join('\n');
}

function renderToolResult(turn, nameByCallId, maxChars) {
  const callId = turn.toolCallId ?? 'unknown';
  const name = turn.name ?? nameByCallId.get(callId) ?? 'tool';
  const body = truncate(contentToText(turn.content), maxChars);
  return `<tool_result name="${name}" call_id="${callId}">\n${body}\n</tool_result>`;
}

export function responseFormatPrompt(format) {
  if (!format || typeof format !== 'object') return '';
  if (format.type === 'json_object') {
    return 'Return a single valid JSON object and nothing else. Do not use markdown fences and do not add commentary outside the JSON.';
  }
  if (format.type === 'json_schema') {
    const name = format.json_schema?.name ?? format.name ?? 'response';
    const schema = format.json_schema?.schema ?? format.schema ?? {};
    return `Return only a single valid JSON value that conforms to the JSON Schema "${name}" below. Do not use markdown fences and do not add commentary.\n\n${JSON.stringify(schema)}`;
  }
  return '';
}

function joinBlocks(...blocks) {
  return blocks.filter((block) => typeof block === 'string' && block.trim()).join('\n\n');
}

function buildPreamble(messages, { systemPrompt = '', toolInstructions = '', responseFormat = null } = {}) {
  const system = (messages ?? [])
    .filter((message) => normalizeRole(message?.role) === 'system')
    .map((message) => contentToText(message.content))
    .filter((text) => text.trim());
  return joinBlocks(system.join('\n\n'), systemPrompt, toolInstructions, responseFormatPrompt(responseFormat));
}

/**
 * Only what is new since the last answer. With `repeatInstructions`, a new user message brings the
 * system prompt and the tools along again, because ChatGPT loses sight of them in a long
 * conversation. Results of tool calls follow right behind them and need no repeat.
 */
export function buildDeltaConversation(deltaMessages, historyMessages, options = {}) {
  const { maxToolResultChars = 20000, repeatInstructions = false, updates = [], suffix = '' } = options;
  const images = [];
  const attachments = [];
  const ctx = { images, attachments, imageCount: 0 };
  const nameByCallId = new Map();

  for (const message of historyMessages ?? []) {
    for (const call of message?.tool_calls ?? []) {
      if (call?.id && call?.function?.name) nameByCallId.set(call.id, call.function.name);
    }
    if (message?.role === 'assistant' && message?.function_call?.name && message?.id) {
      nameByCallId.set(message.id, message.function_call.name);
    }
  }

  const blocks = [];
  for (const message of deltaMessages ?? []) {
    const role = normalizeRole(message?.role);
    if (role === 'user') {
      const text = renderUserContent(message.content, ctx).trim();
      if (text) blocks.push(text);
    } else if (role === 'tool') {
      blocks.push(
        renderToolResult(
          { role: 'tool', content: message.content, toolCallId: message.tool_call_id, name: message.name },
          nameByCallId,
          maxToolResultChars,
        ),
      );
    } else if (role === 'assistant') {
      // Another model answered in between, so ChatGPT has not seen this.
      const text = joinBlocks(contentToText(message.content), renderToolCalls(message.tool_calls));
      if (text) blocks.push(`[assistant]\n${text}`);
    }
  }

  const asks = deltaMessages.some((message) => ['user', 'tool'].includes(normalizeRole(message?.role)));
  if (!asks || !blocks.length) return { prompt: '', images, attachments };

  const changed = updates.map((message) =>
    renderToolResult({ content: message.content, toolCallId: message.tool_call_id, name: message.name }, nameByCallId, maxToolResultChars),
  );
  const repeats = repeatInstructions && deltaMessages.some((message) => normalizeRole(message?.role) === 'user');
  const prompt = joinBlocks(
    repeats ? buildPreamble(historyMessages, options) : '',
    changed.length ? `# Earlier tool results that have changed since\n\n${changed.join('\n\n')}` : '',
    repeats || changed.length ? '# New in this conversation' : '',
    ...blocks,
    suffix,
  );
  return { prompt, images, attachments };
}

export function buildConversation(messages, options = {}) {
  const {
    systemPrompt = '',
    toolInstructions = '',
    responseFormat = null,
    maxToolResultChars = 20000,
    suffix = '',
  } = options;

  const turns = [];
  const images = [];
  const attachments = [];
  const nameByCallId = new Map();
  const ctx = { images, attachments, imageCount: 0 };

  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue;
    if (message.tool_calls) {
      for (const call of message.tool_calls) {
        const id = call?.id;
        const name = call?.function?.name ?? call?.name;
        if (id && name) nameByCallId.set(id, name);
      }
    }
    if (message.function_call?.name && message.id) nameByCallId.set(message.id, message.function_call.name);
  }

  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue;
    const role = normalizeRole(message.role);

    if (role === 'user') {
      const text = renderUserContent(message.content, ctx);
      turns.push({ role: 'user', text });
      continue;
    }

    if (role === 'assistant') {
      const text = contentToText(message.content);
      const blocks = [];
      if (message.tool_calls?.length) blocks.push(renderToolCalls(message.tool_calls));
      if (message.function_call?.name) blocks.push(renderToolCalls([message.function_call]));
      turns.push({ role: 'assistant', text, blocks: blocks.filter(Boolean) });
      continue;
    }

    if (role === 'tool') {
      turns.push({
        role: 'tool',
        content: message.content,
        toolCallId: message.tool_call_id,
        name: message.name,
      });
    }
  }

  const last = turns[turns.length - 1];
  const preamble = buildPreamble(messages, { systemPrompt, toolInstructions, responseFormat });

  if (turns.length === 1 && turns[0].role === 'user') {
    return {
      prompt: `${joinBlocks(preamble, turns[0].text)}${suffix ? `\n\n${suffix}` : ''}`,
      images,
      attachments,
      turns,
    };
  }

  const body = turns
    .map((turn) => {
      if (turn.role === 'tool') return renderToolResult(turn, nameByCallId, maxToolResultChars);
      if (turn.role === 'assistant') {
        const content = [turn.text, ...turn.blocks].filter((value) => typeof value === 'string' && value.trim()).join('\n');
        return `[assistant]\n${content || '(empty)'}`;
      }
      return `[${turn.role}]\n${turn.text}`;
    })
    .join('\n\n');

  let prompt = joinBlocks(preamble, `# Conversation transcript\n\n${body}`);

  if (last?.role === 'tool') {
    prompt += '\n\nContinue the task using the tool results above. Call another tool if needed, otherwise give the final answer.';
  } else if (last?.role === 'assistant') {
    prompt += '\n\nContinue from where the assistant left off.';
  }

  if (suffix) prompt += `\n\n${suffix}`;

  return { prompt, images, attachments, turns };
}

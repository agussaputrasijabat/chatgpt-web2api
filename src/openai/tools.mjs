import crypto from 'node:crypto';

const MAX_CALLS = 32;

function callId(index, name, args) {
  return `call_${crypto.createHash('sha256').update(`${index}:${name}:${args}`).digest('hex').slice(0, 24)}`;
}

function parseJson(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, value: undefined };
  }
}

function scanJsonObjects(text) {
  const found = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start !== -1) {
          found.push(text.slice(start, index + 1));
          start = -1;
        }
      }
    }
  }
  return found;
}

function normalizeCall(raw, opts) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const fn = raw.function && typeof raw.function === 'object' ? raw.function : raw;

  let name = fn.name ?? raw.name ?? raw.tool_name ?? raw.tool;
  if (!name && typeof raw.recipient_name === 'string') name = raw.recipient_name.replace(/^functions\./, '');
  if (typeof name !== 'string' || !name.trim()) return null;
  name = name.trim();

  if (opts.requireKnown && opts.names.size && !opts.names.has(name)) return null;

  let args = fn.arguments ?? raw.arguments ?? raw.parameters ?? raw.args ?? raw.input;
  if (args == null) args = {};
  if (typeof args === 'string') {
    const parsed = parseJson(args);
    args = parsed.ok ? parsed.value : args;
  }
  const argText = typeof args === 'string' ? args : JSON.stringify(args);
  const index = opts.counter.value;
  opts.counter.value += 1;

  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : callId(index, name, argText),
    name,
    arguments: argText,
  };
}

function callsFromValue(value, opts) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap((item) => callsFromValue(item, opts));
  if (typeof value !== 'object') return [];
  if (Array.isArray(value.tool_calls)) return callsFromValue(value.tool_calls, opts);
  if (Array.isArray(value.calls)) return callsFromValue(value.calls, opts);
  if (Array.isArray(value.content) && value.type === 'function') return callsFromValue(value.content, opts);
  const call = normalizeCall(value, opts);
  return call ? [call] : [];
}

function callsFromPayload(payload, opts) {
  const trimmed = payload.trim();
  if (!trimmed) return [];
  const direct = parseJson(trimmed);
  if (direct.ok) return callsFromValue(direct.value, opts);

  const calls = [];
  for (const chunk of scanJsonObjects(trimmed)) {
    const parsed = parseJson(chunk);
    if (parsed.ok) calls.push(...callsFromValue(parsed.value, opts));
  }
  return calls;
}

function overlaps(ranges, start, end) {
  return ranges.some(([from, to]) => start < to && end > from);
}

function findUnclosedStart(text) {
  let cut = null;

  const tagOpenMatches = [...text.matchAll(/<tool_calls?>/gi)];
  const tagCloses = [...text.matchAll(/<\/tool_calls?>/gi)].map((match) => match.index);
  if (tagOpenMatches.length) {
    const lastMatch = tagOpenMatches[tagOpenMatches.length - 1];
    const afterTag = text.slice(lastMatch.index + lastMatch[0].length);
    const hasClose = tagCloses.some((index) => index > lastMatch.index);
    // Only treat it as a real (unfinished) tool call when the payload looks like JSON,
    // so a prose mention such as "write <tool_call> to invoke" is not truncated.
    if (!hasClose && /^\s*[{[]/.test(afterTag)) cut = lastMatch.index;
  }

  const escapeOpens = [...text.matchAll(/<escape\b[^>]*>/gi)].map((match) => match.index);
  if (escapeOpens.length) {
    const lastOpen = escapeOpens[escapeOpens.length - 1];
    const closes = [...text.matchAll(/<\/escape>/gi)].map((match) => match.index);
    if (!closes.some((index) => index > lastOpen)) cut = cut == null ? lastOpen : Math.min(cut, lastOpen);
  }

  const fenceOpens = [...text.matchAll(/```(?:tool_calls?|tool|json)[ \t]*(?=\r?\n)/gi)].map((match) => match.index);
  if (fenceOpens.length) {
    const lastOpen = fenceOpens[fenceOpens.length - 1];
    const closesAfter = [...text.matchAll(/```/g)].map((match) => match.index).filter((index) => index > lastOpen + 3);
    if (!closesAfter.length) cut = cut == null ? lastOpen : Math.min(cut, lastOpen);
  }

  return cut;
}

function applyStop(text, stops) {
  if (!stops?.length) return text;
  let cut = text.length;
  for (const stop of stops) {
    if (!stop) continue;
    const index = text.indexOf(stop);
    if (index !== -1 && index < cut) cut = index;
  }
  return text.slice(0, cut);
}

function holdPartialTag(text) {
  const lastOpen = text.lastIndexOf('<');
  if (lastOpen === -1) return text;
  const tail = text.slice(lastOpen);
  if (tail.includes('>')) return text;
  if (tail.length > 64) return text;
  if (/^<[\s0-9.,;:!?)]/.test(tail)) return text;
  return text.slice(0, lastOpen);
}

const BLOCK_TAGS =
  'row|box|title|caption|card|widget|ui|section|header|footer|columns?|grid|list|item|accordion|tabs?|carousel|timeline|callout|banner|panel|stack|group';
const VOID_TAGS =
  'icon|image|avatar|badge|chip|divider|spacer|spinner|progress|chart|canvas|map|video|audio|citation|cite|weather';

export function sanitizeAssistantText(input) {
  if (!input) return '';
  const segments = String(input).split(/(```[\s\S]*?```)/);

  for (let index = 0; index < segments.length; index += 2) {
    let text = segments[index];

    const escapeOpens = [...text.matchAll(/<escape\b[^>]*>/gi)].map((match) => match.index);
    if (escapeOpens.length) {
      const lastOpen = escapeOpens[escapeOpens.length - 1];
      const closes = [...text.matchAll(/<\/escape>/gi)].map((match) => match.index);
      if (!closes.some((closeIndex) => closeIndex > lastOpen)) text = text.slice(0, lastOpen);
    }

    text = text.replace(/<escape>[\s\S]*?<\/escape>/gi, '');
    text = text.replace(/<cite\b[^>]*>[\s\S]*?<\/cite>/gi, '');
    text = text.replace(/<\/?escape\b[^>]*>/gi, '');
    text = text.replace(/<\/?ui[-_][a-z0-9_-]+\b[^>]*>/gi, '\n');
    text = text.replace(new RegExp(`<(${VOID_TAGS})\\b[^>]*?\\/?>`, 'gi'), ' ');
    text = text.replace(new RegExp(`</?(${BLOCK_TAGS})\\b[^>]*>`, 'gi'), '\n');
    segments[index] = text;
  }

  let output = segments.join('').replace(/\n{3,}/g, '\n\n');
  output = holdPartialTag(output);
  return output.trim();
}


export function parseToolChoice(toolChoice) {
  if (toolChoice == null || toolChoice === 'auto') return { mode: 'auto', name: null };
  if (toolChoice === 'none') return { mode: 'none', name: null };
  if (toolChoice === 'required' || toolChoice === 'any') return { mode: 'required', name: null };
  if (typeof toolChoice === 'object') {
    const name = toolChoice.function?.name ?? toolChoice.name ?? null;
    if (name) return { mode: 'named', name: String(name) };
  }
  return { mode: 'auto', name: null };
}

export function normalizeFunctions(tools, legacyFunctions) {
  const output = [];
  const seen = new Set();
  const raw = Array.isArray(tools) ? [...tools] : [];
  if (Array.isArray(legacyFunctions)) {
    for (const fn of legacyFunctions) raw.push({ type: 'function', function: fn });
  }
  for (const tool of raw) {
    const fn = tool?.type === 'function' ? tool.function ?? tool : tool?.type ? null : tool;
    if (!fn || typeof fn !== 'object') continue;
    if (typeof fn.name !== 'string' || !fn.name.trim()) continue;
    const name = fn.name.trim();
    if (seen.has(name)) continue;
    seen.add(name);
    output.push({
      type: 'function',
      function: {
        name,
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
        ...(fn.strict != null ? { strict: Boolean(fn.strict) } : {}),
      },
    });
  }
  return output;
}

const MAX_COMPACT_SCHEMA = 160;

function compactType(schema, depth = 0) {
  if (!schema || typeof schema !== 'object') return 'any';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length) {
    return schema.enum.slice(0, 10).map((value) => JSON.stringify(value)).join('|');
  }
  if (schema.type === 'array') return `${compactType(schema.items, depth + 1)}[]`;
  if (schema.type === 'object' || schema.properties) {
    if (depth >= 2) return 'object';
    const required = new Set(schema.required ?? []);
    const properties = Object.entries(schema.properties ?? {})
      .slice(0, 20)
      .map(([key, value]) => `${key}${required.has(key) ? '' : '?'}: ${compactType(value, depth + 1)}`);
    let rendered = `{${properties.join(', ')}}`;
    if (rendered.length > MAX_COMPACT_SCHEMA) rendered = `${rendered.slice(0, MAX_COMPACT_SCHEMA)}…}`;
    return rendered;
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    return schema.anyOf.slice(0, 3).map((value) => compactType(value, depth + 1)).join('|');
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) {
    return schema.oneOf.slice(0, 3).map((value) => compactType(value, depth + 1)).join('|');
  }
  return schema.type ?? 'any';
}

function compactArgs(schema) {
  const rendered = compactType(schema ?? { type: 'object', properties: {} });
  return rendered.length > 500 ? `${rendered.slice(0, 500)}…` : rendered;
}

export function toolsPrompt(functions, { toolChoice = 'auto', parallelToolCalls = true, compact = false } = {}) {
  if (!functions?.length) return '';
  const choice = parseToolChoice(toolChoice);

  const catalog = functions
    .map(({ function: fn }) => {
      if (compact) {
        const description = (fn.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
        return `### ${fn.name}${description ? `\n${description}` : ''}\nargs: ${compactArgs(fn.parameters)}`;
      }
      const parameters = JSON.stringify(fn.parameters ?? { type: 'object', properties: {} });
      const description = fn.description ? `\n${fn.description}` : '';
      return `### ${fn.name}${description}\nParameters (JSON Schema): ${parameters}`;
    })
    .join('\n\n');

  const rules = [
    '`arguments` MUST be a valid JSON object that matches the tool parameter schema.',
    'Emit one <tool_call> block per call. For parallel calls, emit several blocks, one after another.',
    'Never wrap a tool call in markdown code fences and never put prose on the same line as a tool call.',
    'After emitting tool calls, stop and wait. The runtime executes them and sends results back as <tool_result name="..." call_id="...">...</tool_result> blocks.',
    'Never fabricate, guess, or write <tool_result> blocks yourself.',
    'If no tool is needed, reply normally without any <tool_call> block.',
    'Do not mention the tool protocol or tool names to the user.',
  ];

  if (compact) {
    rules.push('Argument shapes are abbreviated: `?` marks optional fields and `T[]` means an array of T.');
  }

  if (choice.mode === 'required') rules.push('You MUST call at least one tool in this response.');
  if (choice.mode === 'named') rules.push(`You MUST call the tool "${choice.name}" in this response.`);
  if (!parallelToolCalls) rules.push('Call only one tool at a time and wait for its result before calling another.');

  return [
    '# Tools',
    '',
    'You can use the following tools:',
    '',
    catalog,
    '',
    '## Calling convention',
    '',
    'To call a tool, emit a block exactly like this:',
    '',
    '<tool_call>{"name":"tool_name","arguments":{"key":"value"}}</tool_call>',
    '',
    'Rules:',
    ...rules.map((rule) => `- ${rule}`),
  ].join('\n');
}

export function createToolParser({ functions = [], toolChoice = 'auto', stop = [], maxCalls = MAX_CALLS } = {}) {
  const names = new Set(functions.map((tool) => tool.function?.name).filter(Boolean));
  const choice = parseToolChoice(toolChoice);
  const forcedName = choice.mode === 'named' ? choice.name : null;
  const enabled = names.size > 0;

  return {
    parse(rawText) {
      let text = applyStop(String(rawText ?? ''), stop);
      if (!enabled) {
        return { text: sanitizeAssistantText(text), calls: [] };
      }
      const counter = { value: 0 };
      const entries = [];

      const tagPattern = /<tool_calls?>\s*([\s\S]*?)\s*<\/tool_calls?>/gi;
      let match;
      while ((match = tagPattern.exec(text))) {
        const calls = callsFromPayload(match[1], { names, requireKnown: true, counter });
        if (calls.length) entries.push({ start: match.index, end: match.index + match[0].length, calls });
      }

      const fencePattern = /```(?:tool_calls?|tool|json)[ \t]*\r?\n([\s\S]*?)```/gi;
      while ((match = fencePattern.exec(text))) {
        if (overlaps(entries.map((entry) => [entry.start, entry.end]), match.index, match.index + match[0].length)) continue;
        const calls = callsFromPayload(match[1], { names, requireKnown: true, counter });
        if (calls.length) entries.push({ start: match.index, end: match.index + match[0].length, calls });
      }

      entries.sort((a, b) => a.start - b.start);

      let clean = '';
      let cursor = 0;
      for (const entry of entries) {
        clean += text.slice(cursor, entry.start);
        cursor = entry.end;
      }
      clean += text.slice(cursor);

      const unclosed = findUnclosedStart(clean);
      if (unclosed != null) clean = clean.slice(0, unclosed);

      const calls = entries.flatMap((entry) => entry.calls).slice(0, maxCalls);

      if (!calls.length && (choice.mode === 'required' || choice.mode === 'named')) {
        const trimmed = clean.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          const counterBare = { value: 0 };
          const parsed = callsFromPayload(trimmed, { names, requireKnown: true, counter: counterBare });
          if (parsed.length) {
            calls.push(...parsed);
            clean = '';
          } else if (forcedName && trimmed.startsWith('{')) {
            const bare = parseJson(trimmed);
            if (bare.ok && bare.value && typeof bare.value === 'object' && !Array.isArray(bare.value)) {
              calls.push({
                id: callId(0, forcedName, JSON.stringify(bare.value)),
                name: forcedName,
                arguments: JSON.stringify(bare.value),
              });
              clean = '';
            }
          }
        }
      }

      clean = clean.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n');
      clean = sanitizeAssistantText(clean);

      return { text: clean, calls: calls.slice(0, maxCalls) };
    },
  };
}

export function normalizeTools(tools) {
  const functions = [];
  const builtins = { webSearch: false, deepResearch: false };
  const customNames = new Set();

  for (const tool of Array.isArray(tools) ? tools : []) {
    if (!tool) continue;
    if (typeof tool === 'string') {
      if (tool === 'web_search' || tool === 'web_search_preview') builtins.webSearch = true;
      continue;
    }
    if (typeof tool !== 'object') continue;

    const type = tool.type ?? (tool.name ? 'function' : null);

    if (type === 'function') {
      functions.push(tool);
      continue;
    }

    if (type === 'custom' && typeof tool.name === 'string' && tool.name) {
      customNames.add(tool.name);
      const format = tool.format;
      let formatHint = '';
      if (format?.definition && typeof format.definition === 'string') {
        formatHint = `\n\nInput format (${format.syntax ?? format.type ?? 'grammar'}):\n${format.definition.slice(0, 2000)}`;
      }
      functions.push({
        type: 'function',
        function: {
          name: tool.name,
          description: `${tool.description ?? ''}${formatHint}`.trim(),
          parameters: {
            type: 'object',
            properties: {
              input: { type: 'string', description: 'Complete raw input for the tool' },
            },
            required: ['input'],
            additionalProperties: false,
          },
        },
      });
      continue;
    }

    if (type === 'web_search' || type === 'web_search_preview' || type === 'browsing') {
      builtins.webSearch = true;
      continue;
    }

    if (type === 'deep_research') {
      builtins.deepResearch = true;
    }
  }

  return { functions, builtins, customNames };
}


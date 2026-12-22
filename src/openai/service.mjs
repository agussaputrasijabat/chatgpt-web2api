import { resolveModel } from '../config.mjs';
import { buildConversation, buildDeltaConversation, normalizeRole } from './messages.mjs';
import { normalizeFunctions, normalizeTools, parseToolChoice, toolsPrompt } from './tools.mjs';
import { runCompletion } from './completion.mjs';

export function mapReasoningEffort(value) {
  if (!value) return null;
  const effort = String(value).toLowerCase();
  if (effort === 'high' || effort === 'extended') return 'extended';
  if (effort === 'medium' || effort === 'standard' || effort === 'low' || effort === 'minimal') return 'standard';
  return null;
}

let lastCompactSize = 0;

function trimToBudget(messages, build, maxChars) {
  let working = messages;
  let result = build(working);
  let dropped = 0;

  while (result.prompt.length > maxChars && working.length > 1) {
    const system = working.filter((message) => normalizeRole(message.role) === 'system');
    const rest = working.filter((message) => normalizeRole(message.role) !== 'system');
    if (rest.length <= 1) break;
    rest.shift();
    while (rest.length > 1 && normalizeRole(rest[0].role) !== 'user') rest.shift();
    if (rest.length === working.length - system.length) break;
    working = [...system, ...rest];
    result = build(working);
    dropped += 1;
  }

  return { result, dropped };
}

export function prepareTurn(ctx, request) {
  const {
    messages,
    model,
    tools,
    legacyFunctions,
    toolChoice = 'auto',
    parallelToolCalls = true,
    responseFormat = null,
    stop = [],
    deltaMessages = null,
    updatedResults = [],
    repeatInstructions = null,
  } = request;

  const { functions, builtins, customNames } = normalizeTools(tools);
  const mergedFunctions = normalizeFunctions(functions, legacyFunctions);

  const choice = parseToolChoice(toolChoice);
  const activeFunctions = !ctx.config.toolsEnabled || choice.mode === 'none' ? [] : mergedFunctions;

  let toolInstructions = '';
  if (activeFunctions.length) {
    const full = toolsPrompt(activeFunctions, { toolChoice, parallelToolCalls });
    const maxChars = ctx.config.toolPromptMaxChars ?? 60000;
    if (full.length > maxChars) {
      toolInstructions = toolsPrompt(activeFunctions, { toolChoice, parallelToolCalls, compact: true });
      if (lastCompactSize !== full.length) {
        lastCompactSize = full.length;
        ctx.log?.warn?.(
          `tool catalog too large (${full.length} chars > ${maxChars}); using compact schemas (${toolInstructions.length} chars)`,
        );
      }
    } else {
      toolInstructions = full;
    }
  }

  let suffix = '';
  if (activeFunctions.length && choice.mode === 'required') {
    suffix =
      'IMPORTANT: You must call at least one tool right now. Reply only with one or more <tool_call> blocks and no plain text.';
  }
  if (activeFunctions.length && choice.mode === 'named') {
    suffix = `IMPORTANT: You must call the tool "${choice.name}" right now. Reply only with a <tool_call> block and no plain text.`;
  }

  let resolvedModel = resolveModel(model);
  const wantsThinking = Boolean(request.reasoningEffort) && !resolvedModel.endsWith('-thinking') && !resolvedModel.endsWith('-instant') && resolvedModel !== 'auto';
  if (wantsThinking) {
    const candidate = `${resolvedModel}-thinking`;
    if (ctx.config.modelCatalog.includes(candidate)) resolvedModel = candidate;
  }
  const effortSource =
    request.thinkingEffort ??
    (request.reasoningEffort && resolvedModel.endsWith('-thinking') ? request.reasoningEffort : null);

  const promptOptions = {
    systemPrompt: [ctx.config.extraSystemPrompt, ctx.config.responseStyle].filter(Boolean).join('\n\n'),
    toolInstructions,
    responseFormat,
    maxToolResultChars: ctx.config.maxToolResultChars,
    suffix,
  };
  const maxPromptChars = ctx.config.maxPromptChars ?? 170000;
  const build = (history) => buildConversation(history, promptOptions);

  let conversation = null;
  let usedDelta = false;
  if (deltaMessages?.length) {
    const buildDelta = (repeat) =>
      buildDeltaConversation(deltaMessages, messages, { ...promptOptions, repeatInstructions: repeat, updates: updatedResults });
    // Without the tools at hand the model tells the user it cannot do what it did a moment ago.
    let delta = buildDelta(repeatInstructions ?? activeFunctions.length > 0);
    if (delta.prompt.length > maxPromptChars) delta = buildDelta(false);
    if (delta.prompt && delta.prompt.length <= maxPromptChars) {
      conversation = delta;
      usedDelta = true;
    }
  }

  if (!conversation) {
    const trimmed = trimToBudget(messages, build, maxPromptChars);
    if (trimmed.dropped) ctx.log?.info?.(`prompt budget: dropped ${trimmed.dropped} oldest turn(s)`);
    conversation = trimmed.result;
  }

  const { prompt, images, attachments } = conversation;

  return {
    prompt,
    images,
    attachments,
    functions: activeFunctions,
    builtins,
    customNames,
    toolChoice,
    parallelToolCalls,
    stop: Array.isArray(stop) ? stop.filter(Boolean).slice(0, 4) : [],
    model: resolvedModel,
    thinkingEffort: mapReasoningEffort(effortSource),
    responseFormat,
    usedDelta,
  };
}

export async function executeTurn(ctx, prepared, { signal, onText, onReasoning, onToolCall, timeoutMs, conversationId = null, parentMessageId = null, conversationAccountId = null } = {}) {
  return runCompletion({
    pool: ctx.pool,
    baseUrl: ctx.config.baseUrl,
    prompt: prepared.prompt,
    images: prepared.images,
    attachments: prepared.attachments,
    model: prepared.model,
    webSearch: prepared.builtins.webSearch,
    deepResearch: prepared.builtins.deepResearch,
    tools: prepared.functions,
    toolChoice: prepared.toolChoice,
    stop: prepared.stop,
    thinkingEffort: prepared.thinkingEffort,
    conversationId,
    parentMessageId,
    conversationAccountId,
    signal,
    timeoutMs: timeoutMs ?? ctx.config.requestTimeoutMs,
    uploadCache: ctx.uploadCache,
    fileStore: ctx.fileStore,
    proxyPool: ctx.proxies,
    allowPrivateUrls: ctx.config.allowPrivateUrls,
    log: ctx.log,
    onText,
    onReasoning,
    onToolCall,
  });
}

export function isForcedToolChoice(toolChoice) {
  if (toolChoice === 'required' || toolChoice === 'any') return true;
  if (!toolChoice || typeof toolChoice !== 'object') return false;
  return Boolean(toolChoice.function?.name || toolChoice.name);
}

export async function executeWithForcedRetry(
  ctx,
  prepared,
  { signal, allowRetry = true, conversationId = null, parentMessageId = null, conversationAccountId = null } = {},
) {
  const started = Date.now();
  const first = await executeTurn(ctx, prepared, { signal, conversationId, parentMessageId, conversationAccountId });
  if (!allowRetry || conversationId || first.calls.length || !isForcedToolChoice(prepared.toolChoice)) return first;

  const remaining = Math.max(5000, (ctx.config.requestTimeoutMs ?? 300000) - (Date.now() - started));
  ctx.log.warn('forced tool_choice produced no tool call; retrying once');
  return executeTurn(
    ctx,
    {
      ...prepared,
      prompt: `${prepared.prompt}\n\nYour previous reply did not include a tool call. You MUST output only a <tool_call> block now, with no plain text.`,
    },
    { signal, timeoutMs: remaining, conversationId, parentMessageId },
  );
}

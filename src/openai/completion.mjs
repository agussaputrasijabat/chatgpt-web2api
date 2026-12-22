import crypto from 'node:crypto';
import { HttpError } from '../lib/http.mjs';
import { createToolParser } from './tools.mjs';
import { proxyCooldownFor } from '../proxy.mjs';
import { assertPublicHttpUrl } from '../lib/net-guard.mjs';
import { streamConversation, uploadFile as uploadUpstreamFile, TurnState, UpstreamError } from '../upstream/chatgpt.mjs';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024;

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

function commonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length);
  let index = 0;
  while (index < max && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return index;
}

function combineSignals(signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

function cooldownFor(error) {
  if (!(error instanceof UpstreamError)) return 15000;
  if (error.retryAfterMs) return Math.min(error.retryAfterMs, 10 * 60 * 1000);
  if (error.status === 429) return 60000;
  if (error.status === 401 || error.status === 403) return 5 * 60 * 1000;
  return 20000;
}

function isRetryable(error) {
  if (error instanceof HttpError) return false;
  if (error instanceof UpstreamError) return error.retryable;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return false;
  return true;
}

export function shouldPenalizeAccount(error) {
  if (error instanceof HttpError) return false;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return false;
  if (error instanceof UpstreamError) {
    return error.status === 401 || error.status === 403 || error.status === 429 || error.status >= 500;
  }
  return false;
}

function shouldPenalizeProxy(error) {
  if (error instanceof HttpError) return false;
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return false;
  if (error instanceof UpstreamError) {
    if (error.status === 429) return false;
    return error.status === 403 || error.status === 407 || error.status === 451 || error.status >= 500;
  }
  return true;
}

/** ChatGPT no longer has the conversation, or not on an account that can answer now. */
export class ConversationLostError extends HttpError {
  constructor() {
    super('The ChatGPT conversation cannot be continued', { status: 502, code: 'conversation_lost' });
  }
}

function isConversationLost(error, accountCount) {
  if (!(error instanceof UpstreamError)) return false;
  // Not for uploads and the like, which a new conversation would not help.
  if (error.request === 'conversation' && [400, 404, 410, 413, 422].includes(error.status)) return true;
  if (/conversation.{0,30}(not.?found|does not exist)|can.?t load conversation/i.test(error.message)) return true;
  return accountCount > 1 && [401, 403, 429].includes(error.status);
}

export function normalizeError(error) {
  if (error instanceof HttpError) return error;
  if (error?.name === 'TimeoutError' || error?.code === 'ETIMEDOUT') {
    return new HttpError('Upstream request timed out', { status: 504, code: 'upstream_timeout' });
  }
  if (error?.name === 'AbortError') {
    return new HttpError('Request aborted', { status: 499, code: 'request_aborted' });
  }
  if (error instanceof UpstreamError) {
    if (error.status === 401 || error.status === 403) {
      return new HttpError('ChatGPT rejected the account credentials. Refresh the session file or CHATGPT_TOKEN.', {
        status: 401,
        code: 'upstream_auth_failed',
      });
    }
    if (error.status === 429) {
      return new HttpError('ChatGPT rate limit reached. Retry shortly or add another account.', {
        status: 429,
        code: 'upstream_rate_limited',
      });
    }
    return new HttpError('Upstream request failed', { status: 502, code: 'upstream_error' });
  }
  return new HttpError(error?.message || 'Upstream failure', { status: 502, code: 'upstream_error' });
}

function parseDataUri(uri, fallbackName = 'image') {
  const comma = uri.indexOf(',');
  if (comma === -1) throw new HttpError('Malformed data URI', { status: 400, code: 'invalid_data_uri' });
  const header = uri.slice(5, comma);
  const body = uri.slice(comma + 1);
  const isBase64 = /;base64/i.test(header);
  const mimeType = header.split(';')[0] || 'application/octet-stream';
  let buffer;
  try {
    buffer = isBase64 ? Buffer.from(body, 'base64') : Buffer.from(decodeURIComponent(body), 'utf8');
  } catch {
    throw new HttpError('Malformed data URI payload', { status: 400, code: 'invalid_data_uri' });
  }
  return { buffer, mimeType, name: fallbackName };
}

async function fetchBytes(url, signal, allowPrivate) {
  let current = url;

  for (let hop = 0; hop < 4; hop += 1) {
    let target;
    try {
      target = await assertPublicHttpUrl(current, { allowPrivate });
    } catch (error) {
      throw new HttpError(error.message, { status: 400, code: 'asset_url_blocked' });
    }
    const response = await fetch(target, {
      signal: combineSignals([signal, AbortSignal.timeout(15000)]),
      redirect: 'manual',
      headers: { 'user-agent': 'chatgpt-web2api/1.0' },
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) {
        throw new HttpError('Remote asset redirect without a location', { status: 400, code: 'asset_fetch_failed' });
      }
      current = new URL(location, target).toString();
      continue;
    }

    if (!response.ok) {
      throw new HttpError('Failed to fetch remote asset', { status: 400, code: 'asset_fetch_failed' });
    }
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_IMAGE_BYTES) {
      throw new HttpError('Remote asset is too large', { status: 413, code: 'asset_too_large' });
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new HttpError('Remote asset is too large', { status: 413, code: 'asset_too_large' });
    }
    const mimeType = response.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
    return { buffer, mimeType };
  }

  throw new HttpError('Too many redirects fetching remote asset', { status: 400, code: 'asset_fetch_failed' });
}

async function loadAsset(input, signal, allowPrivate) {
  if (!input) throw new HttpError('Invalid asset', { status: 400 });
  if (input.kind === 'data') return parseDataUri(input.value, input.name ?? 'asset');
  if (input.kind === 'url') {
    const fetched = await fetchBytes(input.value, signal, allowPrivate);
    return { ...fetched, name: input.name ?? 'asset' };
  }
  throw new HttpError(`Unsupported asset source: ${input.kind}`, { status: 400 });
}

export class UploadCache {
  constructor(limit = 200) {
    this.limit = Math.max(1, limit);
    this.map = new Map();
  }

  get(key) {
    const value = this.map.get(key);
    if (!value) return null;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key, value) {
    this.map.set(key, value);
    while (this.map.size > this.limit) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }
}

async function prepareImages(images, account, { baseUrl, uploadCache, signal, fileStore, proxy, allowPrivateUrls }) {
  if (!images?.length) return [];
  if (!account) {
    throw new HttpError('Vision requires a logged-in ChatGPT account. Set CHATGPT_TOKEN or CHATGPT_SESSION_FILE.', {
      status: 401,
      code: 'account_required',
    });
  }
  const prepared = [];
  for (const image of images) {
    let buffer;
    let mimeType;
    let name;

    if (image.kind === 'file_id') {
      const item = fileStore?.get(image.value);
      if (!item) {
        throw new HttpError(`Image file ${image.value} not found`, { status: 404, param: 'file_id', code: 'file_not_found' });
      }
      buffer = fileStore.read(item.id);
      if (!buffer) {
        throw new HttpError(`Stored image ${item.id} is missing from disk`, { status: 404, code: 'file_not_found' });
      }
      mimeType = item.mime_type;
      name = item.filename;
    } else {
      const loaded = await loadAsset(image, signal, allowPrivateUrls);
      buffer = loaded.buffer;
      mimeType = loaded.mimeType;
      name = loaded.name;
    }

    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new HttpError(`Image exceeds ${MAX_IMAGE_BYTES} bytes`, { status: 413, code: 'image_too_large' });
    }
    const cacheKey = `${account.id}:${account.accountId ?? ''}:img:${sha256(buffer)}`;
    let meta = uploadCache.get(cacheKey);
    if (!meta) {
      const uploaded = await uploadUpstreamFile(buffer, {
        account,
        accessToken: account.token,
        accountId: account.accountId,
        baseUrl,
        name: name ?? 'image.png',
        mimeType: mimeType ?? 'image/png',
        useCase: 'multimodal',
        signal,
        proxy,
      });
      meta = {
        fileId: uploaded.fileId,
        name: name ?? 'image.png',
        mimeType: mimeType ?? 'image/png',
        size: buffer.length,
        width: uploaded.width,
        height: uploaded.height,
      };
      uploadCache.set(cacheKey, meta);
    }
    prepared.push(meta);
  }
  return prepared;
}

async function prepareAttachments(attachments, account, { baseUrl, uploadCache, fileStore, signal, proxy, allowPrivateUrls }) {
  if (!attachments?.length) return [];
  if (!account) {
    throw new HttpError('File attachments require a logged-in ChatGPT account. Set CHATGPT_TOKEN or CHATGPT_SESSION_FILE.', {
      status: 401,
      code: 'account_required',
    });
  }

  const prepared = [];
  for (const attachment of attachments) {
    let buffer = null;
    let mimeType = attachment.mimeType ?? 'application/octet-stream';
    let name = attachment.name ?? 'file';

    if (attachment.kind === 'file_id') {
      const item = fileStore?.get(attachment.value);
      if (!item) {
        prepared.push({
          fileId: attachment.value,
          name,
          mimeType,
          size: null,
        });
        continue;
      }
      if (item.upstream_id && item.account_id === account.id) {
        prepared.push({ fileId: item.upstream_id, name: item.filename, mimeType: item.mime_type, size: item.bytes });
        continue;
      }
      buffer = fileStore.read(item.id);
      if (!buffer) throw new HttpError(`Stored file ${item.id} is missing from disk`, { status: 404, code: 'file_not_found' });
      mimeType = item.mime_type;
      name = item.filename;
    } else {
      const loaded = await loadAsset(attachment, signal, allowPrivateUrls);
      buffer = loaded.buffer;
      mimeType = loaded.mimeType;
      name = loaded.name;
    }

    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new HttpError(`Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`, { status: 413, code: 'attachment_too_large' });
    }

    const cacheKey = `${account.id}:${account.accountId ?? ''}:file:${sha256(buffer)}`;
    let meta = uploadCache.get(cacheKey);
    if (!meta) {
      const useCase = mimeType.startsWith('image/') ? 'multimodal' : 'my_files';
      const uploaded = await uploadUpstreamFile(buffer, {
        account,
        accessToken: account.token,
        accountId: account.accountId,
        baseUrl,
        name,
        mimeType,
        useCase,
        signal,
        proxy,
      });
      meta = { fileId: uploaded.fileId, name, mimeType, size: buffer.length };
      uploadCache.set(cacheKey, meta);
      if (attachment.kind === 'file_id') {
        fileStore?.update(attachment.value, { upstream_id: uploaded.fileId, account_id: account.id });
      }
    }
    prepared.push(meta);
  }
  return prepared;
}

export async function withAccount(pool, fn, { proxyPool } = {}) {
  const accountCount = Math.max(1, pool.size);
  const proxyCount = proxyPool?.size ?? 0;
  const maxAttempts = Math.min(5, Math.max(accountCount, proxyCount > 1 ? Math.min(3, proxyCount) : 1));
  const triedAccounts = new Set();
  const triedProxies = new Set();
  let lastError = null;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const account = pool.pick(accountCount > 1 ? triedAccounts : new Set());
    if (accountCount > 1 && !account) break;
    if (account && accountCount > 1) triedAccounts.add(account.id);

    let proxy = proxyPool ? proxyPool.pick(account?.id ?? null, triedProxies) : null;
    if (!proxy && proxyCount > 0) proxy = proxyPool.pick(account?.id ?? null, new Set());
    if (!proxy && proxyCount > 0) {
      throw new HttpError('No outbound proxy available', { status: 503, code: 'no_proxy' });
    }
    if (proxy && proxyCount > 1) triedProxies.add(proxy.id);

    try {
      const result = await fn(account, { proxy });
      if (account) pool.reward(account);
      proxyPool?.reward(proxy);
      return { result, account, proxy };
    } catch (error) {
      if (!(error instanceof HttpError)) {
        const detail = String(error?.message ?? '').replace(/Bearer\s+\S+/gi, 'Bearer ***');
        log?.warn?.(`upstream attempt ${attempt + 1} failed: ${error?.name ?? 'Error'} ${error?.status ?? ''} prompt=${prompt.length} tools=${JSON.stringify(tools).length} ${detail.slice(0, 300)}`);
      }
      if (account && shouldPenalizeAccount(error)) pool.penalize(account, cooldownFor(error));
      if (proxy && shouldPenalizeProxy(error)) proxyPool.penalize(proxy, proxyCooldownFor(error));
      if (isRetryable(error) && attempt < maxAttempts - 1) {
        lastError = error;
        continue;
      }
      throw normalizeError(error);
    }
  }

  throw normalizeError(lastError ?? new HttpError('No ChatGPT account available', { status: 503, code: 'no_account' }));
}

export async function runCompletion(options) {
  const {
    pool,
    baseUrl,
    prompt,
    images = [],
    attachments = [],
    model = 'auto',
    webSearch = false,
    deepResearch = false,
    tools = [],
    toolChoice = 'auto',
    stop = [],
    thinkingEffort = null,
    conversationId = null,
    parentMessageId = null,
    conversationAccountId = null,
    signal,
    timeoutMs = 300000,
    onText,
    onReasoning,
    onToolCall,
    uploadCache,
    fileStore,
    proxyPool,
    allowPrivateUrls = false,
    log = null,
  } = options;

  const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : 0;
  const remainingMs = () => (deadline ? deadline - Date.now() : 0);

  const accountCount = Math.max(1, pool.size);
  const proxyCount = proxyPool?.size ?? 0;
  const maxAttempts = Math.min(5, Math.max(accountCount, proxyCount > 1 ? Math.min(3, proxyCount) : 1));
  const triedAccounts = new Set();
  const triedProxies = new Set();
  let lastError = null;

  // A conversation exists only on the account it was started with.
  const owner = conversationId && conversationAccountId ? pool.find(conversationAccountId) : null;
  if (conversationId && conversationAccountId && !owner) throw new ConversationLostError();

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const account = owner ?? pool.pick(accountCount > 1 ? triedAccounts : new Set());
    if (accountCount > 1 && !account) break;
    if (account && accountCount > 1) triedAccounts.add(account.id);

    let proxy = proxyPool ? proxyPool.pick(account?.id ?? null, triedProxies) : null;
    if (!proxy && proxyCount > 0) proxy = proxyPool.pick(account?.id ?? null, new Set());
    if (!proxy && proxyCount > 0) {
      throw new HttpError('No outbound proxy available', { status: 503, code: 'no_proxy' });
    }
    if (proxy && proxyCount > 1) triedProxies.add(proxy.id);

    const left = remainingMs();
    if (deadline && left <= 0) {
      throw new HttpError('Upstream request timed out', { status: 504, code: 'upstream_timeout' });
    }
    const prepSignal = combineSignals([signal, deadline ? AbortSignal.timeout(Math.max(1, left)) : null]);

    let emitted = false;

    try {
      const preparedImages = await prepareImages(images, account, {
        baseUrl,
        uploadCache,
        signal: prepSignal,
        fileStore,
        proxy,
        allowPrivateUrls,
      });
      const preparedAttachments = await prepareAttachments(attachments, account, {
        baseUrl,
        uploadCache,
        fileStore,
        signal: prepSignal,
        proxy,
        allowPrivateUrls,
      });

      const credentials = account
        ? { account, accessToken: account.token, accountId: account.accountId }
        : {};
      const composed = combineSignals([signal, deadline ? AbortSignal.timeout(Math.max(1, remainingMs())) : null]);

      const state = new TurnState();
      const parser = createToolParser({ functions: tools, toolChoice, stop });
      let textCursor = '';
      let reasoningCursor = '';
      let callCursor = 0;

      const flush = () => {
        const parsed = parser.parse(state.text);

        if (parsed.text.length > textCursor.length) {
          let delta;
          if (parsed.text.startsWith(textCursor)) {
            delta = parsed.text.slice(textCursor.length);
          } else {
            delta = parsed.text.slice(commonPrefixLength(parsed.text, textCursor));
          }
          if (delta) {
            emitted = true;
            onText?.(delta);
          }
          textCursor = parsed.text;
        }

        const reasoning = state.reasoning;
        if (reasoning.length > reasoningCursor.length && reasoning.startsWith(reasoningCursor)) {
          const delta = reasoning.slice(reasoningCursor.length);
          if (delta) {
            emitted = true;
            onReasoning?.(delta);
          }
          reasoningCursor = reasoning;
        }

        while (callCursor < parsed.calls.length) {
          emitted = true;
          onToolCall?.(parsed.calls[callCursor], callCursor);
          callCursor += 1;
        }

        return parsed;
      };

      for await (const event of streamConversation(prompt, preparedImages, {
        ...credentials,
        baseUrl,
        model,
        webSearch,
        deepResearch,
        attachments: preparedAttachments,
        signal: composed,
        proxy,
        thinkingEffort,
        conversationId,
        parentMessageId,
      })) {
        state.apply(event);
        flush();
        if (signal?.aborted) break;
      }

      const parsed = flush();
      for (const match of parsed.text.matchAll(/https?:\/\/[^\s)\]>"']+/g)) state.addSource(match[0]);

      if (account) pool.reward(account);
      proxyPool?.reward(proxy);

      return {
        text: parsed.text,
        reasoning: state.reasoning,
        calls: parsed.calls,
        images: state.images,
        sources: state.sources,
        conversationId: state.conversationId,
        parentMessageId: state.lastAssistantId,
        account: account ? { id: account.id, label: account.label } : null,
        proxy: proxy ? { id: proxy.id, label: proxy.label } : null,
      };
    } catch (error) {
      if (!(error instanceof HttpError)) {
        const detail = String(error?.message ?? '').replace(/Bearer\s+\S+/gi, 'Bearer ***');
        log?.warn?.(`upstream attempt ${attempt + 1} failed: ${error?.name ?? 'Error'} ${error?.status ?? ''} prompt=${prompt.length} tools=${JSON.stringify(tools).length} ${detail.slice(0, 300)}`);
      }
      if (account && shouldPenalizeAccount(error)) pool.penalize(account, cooldownFor(error));
      if (proxy && shouldPenalizeProxy(error)) proxyPool.penalize(proxy, proxyCooldownFor(error));
      if (conversationId && !emitted && isConversationLost(error, accountCount)) throw new ConversationLostError();
      if (!emitted && isRetryable(error) && attempt < maxAttempts - 1) {
        lastError = error;
        continue;
      }
      throw normalizeError(error);
    }
  }

  throw normalizeError(lastError ?? new HttpError('No ChatGPT account available', { status: 503, code: 'no_account' }));
}

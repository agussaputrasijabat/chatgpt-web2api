import crypto from 'node:crypto';
import { HttpError } from '../lib/http.mjs';
import { createToolParser } from './tools.mjs';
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
    return new HttpError(error.message, { status: 502, code: 'upstream_error' });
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

async function fetchBytes(url, signal) {
  if (!/^https?:\/\//i.test(url)) {
    throw new HttpError('Only http(s) URLs are supported for remote assets', { status: 400, code: 'invalid_url' });
  }
  const response = await fetch(url, {
    signal,
    redirect: 'follow',
    headers: { 'user-agent': 'chatgpt-web2api/1.0' },
  });
  if (!response.ok) {
    throw new HttpError(`Failed to fetch remote asset (HTTP ${response.status})`, { status: 400, code: 'asset_fetch_failed' });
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

async function loadAsset(input, signal) {
  if (!input) throw new HttpError('Invalid asset', { status: 400 });
  if (input.kind === 'data') return parseDataUri(input.value, input.name ?? 'asset');
  if (input.kind === 'url') {
    const fetched = await fetchBytes(input.value, signal);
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

async function prepareImages(images, account, { baseUrl, uploadCache, signal, fileStore }) {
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
      const loaded = await loadAsset(image, signal);
      buffer = loaded.buffer;
      mimeType = loaded.mimeType;
      name = loaded.name;
    }

    if (buffer.length > MAX_IMAGE_BYTES) {
      throw new HttpError(`Image exceeds ${MAX_IMAGE_BYTES} bytes`, { status: 413, code: 'image_too_large' });
    }
    const cacheKey = `${account.id}:img:${sha256(buffer)}`;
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

async function prepareAttachments(attachments, account, { baseUrl, uploadCache, fileStore, signal }) {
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
      const loaded = await loadAsset(attachment, signal);
      buffer = loaded.buffer;
      mimeType = loaded.mimeType;
      name = loaded.name;
    }

    if (buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new HttpError(`Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`, { status: 413, code: 'attachment_too_large' });
    }

    const cacheKey = `${account.id}:file:${sha256(buffer)}`;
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

export async function withAccount(pool, fn) {
  const total = Math.max(1, pool.size);
  const tried = new Set();
  let lastError = null;

  for (let attempt = 0; attempt < total; attempt += 1) {
    const account = pool.pick(tried);
    if (pool.size && !account) break;
    if (account) tried.add(account.id);
    try {
      const result = await fn(account);
      if (account) pool.reward(account);
      return { result, account };
    } catch (error) {
      if (account) pool.penalize(account, cooldownFor(error));
      if (isRetryable(error) && attempt < total - 1) {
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
    signal,
    timeoutMs = 300000,
    onText,
    onReasoning,
    onToolCall,
    uploadCache,
    fileStore,
  } = options;

  const total = Math.max(1, pool.size);
  const tried = new Set();
  let lastError = null;

  for (let attempt = 0; attempt < total; attempt += 1) {
    const account = pool.pick(tried);
    if (pool.size && !account) break;
    if (account) tried.add(account.id);

    let emitted = false;

    try {
      const preparedImages = await prepareImages(images, account, {
        baseUrl,
        uploadCache,
        signal,
        fileStore,
      });
      const preparedAttachments = await prepareAttachments(attachments, account, { baseUrl, uploadCache, fileStore, signal });

      const credentials = account
        ? { account, accessToken: account.token, accountId: account.accountId }
        : {};
      const composed = combineSignals([signal, timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null]);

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
      })) {
        state.apply(event);
        flush();
        if (signal?.aborted) break;
      }

      const parsed = flush();
      for (const match of parsed.text.matchAll(/https?:\/\/[^\s)\]>"']+/g)) state.addSource(match[0]);

      if (account) pool.reward(account);

      return {
        text: parsed.text,
        reasoning: state.reasoning,
        calls: parsed.calls,
        images: state.images,
        sources: state.sources,
        conversationId: state.conversationId,
        parentMessageId: state.lastAssistantId,
        account: account ? { id: account.id, label: account.label } : null,
      };
    } catch (error) {
      if (account) pool.penalize(account, cooldownFor(error));
      if (!emitted && isRetryable(error) && attempt < total - 1) {
        lastError = error;
        continue;
      }
      throw normalizeError(error);
    }
  }

  throw normalizeError(lastError ?? new HttpError('No ChatGPT account available', { status: 503, code: 'no_account' }));
}

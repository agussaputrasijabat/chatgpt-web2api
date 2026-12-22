import crypto from 'node:crypto';
import { assertPublicHttpUrl } from '../lib/net-guard.mjs';

const DEFAULT_BASE = 'https://android.chat.openai.com';
const ANON = '/backend-anon';
const AUTHED = '/backend-api';
const UA = 'ChatGPT/1.2026.307 (Android 14; sdk 34)';
const DEVICE = '00000000-0000-4000-8000-000000000000';
const VERSION = '1.2026.307';

const uuid = () => crypto.randomUUID();

export class UpstreamError extends Error {
  constructor(message, { status = 502, code = 'upstream_error', retryable = false, retryAfterMs = null, detail = null, request = null } = {}) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
    this.detail = detail;
    this.request = request;
  }
}

function baseUrl(opts = {}) {
  return (opts.baseUrl || process.env.CHATGPT_BASE_URL || DEFAULT_BASE).replace(/\/+$/, '');
}

function identity(opts = {}) {
  const token = opts.accessToken || opts.account?.token || process.env.CHATGPT_TOKEN || null;
  const accountId = opts.accountId || opts.account?.accountId || process.env.CHATGPT_ACCOUNT_ID || null;
  return { token: token || null, accountId: accountId || null, prefix: token ? AUTHED : ANON };
}

function baseHeaders(opts, extra = {}) {
  const { token, accountId } = identity(opts);
  const headers = {
    'user-agent': opts.userAgent ?? UA,
    'oai-device-id': opts.deviceId ?? DEVICE,
    'oai-client-version': opts.clientVersion ?? VERSION,
    ...extra,
  };
  if (token) headers.authorization = `Bearer ${token}`;
  if (accountId) headers['chatgpt-account-id'] = accountId;
  return headers;
}

function trustedDownloadHost(hostname) {
  const host = String(hostname).toLowerCase();
  return (
    host === 'chatgpt.com' ||
    host.endsWith('.chatgpt.com') ||
    host === 'openai.com' ||
    host.endsWith('.openai.com') ||
    host.endsWith('.oaiusercontent.com') ||
    host.endsWith('.blob.core.windows.net')
  );
}

function req(opts, url, init = {}) {
  const proxy = opts.proxy?.url;
  return proxy ? fetch(url, { ...init, proxy }) : fetch(url, init);
}

async function solveProofOfWork(spec) {
  const cfg = spec.proofofwork?.config || spec;
  const difficulty = typeof cfg.difficulty === 'object' ? cfg.difficulty.value : Number(cfg.difficulty);
  const line = cfg.required?.line ?? String(cfg.required ?? '');
  const prefix = '0'.repeat(difficulty || 0);
  const target = cfg.required?.prefix ? `${line}${cfg.required.prefix}` : line;
  for (let nonce = 0; nonce < 1e8; nonce += 1) {
    const hex = crypto.createHash('sha256').update(`${target}${nonce}`).digest('hex');
    if (hex.startsWith(prefix)) return { line, nonce };
    if ((nonce & 0x7fff) === 0) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new UpstreamError('proof-of-work: nonce space exhausted', { code: 'proof_of_work_exhausted' });
}

const SENTINEL_TTL_MS = 30000;
const sentinelCache = new Map();

function sentinelKey(opts) {
  const { token } = identity(opts);
  const proxy = opts.proxy?.url ?? 'direct';
  return crypto.createHash('sha256').update(`${token ?? 'guest'}|${proxy}`).digest('hex');
}

function invalidateSentinel(opts) {
  sentinelCache.delete(sentinelKey(opts));
}

async function httpError(res, label) {
  const text = await res.text().catch(() => '');
  let message = text;
  try {
    const parsed = JSON.parse(text);
    message = parsed.detail || parsed.error?.message || parsed.message || text;
    if (typeof message !== 'string') message = JSON.stringify(message);
  } catch {
    /* keep raw text */
  }
  const retryAfter = Number(res.headers.get('retry-after'));
  throw new UpstreamError(`${label} HTTP ${res.status}: ${String(message).slice(0, 600)}`, {
    status: res.status,
    code: res.status === 429 ? 'rate_limit_error' : res.status === 401 || res.status === 403 ? 'authentication_error' : 'upstream_error',
    retryable: [401, 403, 408, 409, 429].includes(res.status) || res.status >= 500,
    retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : null,
    detail: text.slice(0, 4000) || null,
    request: label,
  });
}

export async function chatRequirements(opts = {}) {
  const cacheKey = sentinelKey(opts);
  const cached = sentinelCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const { prefix } = identity(opts);
  const headers = baseHeaders(opts, {
    'content-type': 'application/json',
    'openai-sentinel-chat-requirements-token': 'undefined',
  });

  const first = await req(opts, `${baseUrl(opts)}${prefix}/sentinel/chat-requirements`, {
    method: 'POST',
    headers,
    body: '{}',
    signal: opts.signal,
  });
  if (!first.ok) await httpError(first, 'chat-requirements');
  const data = await first.json();
  if (!data.proofofwork) {
    sentinelCache.set(cacheKey, { data, expiresAt: Date.now() + SENTINEL_TTL_MS });
    return data;
  }

  const answer = await solveProofOfWork(data);
  const second = await req(opts, `${baseUrl(opts)}${prefix}/sentinel/chat-requirements`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ proofofwork: answer }),
    signal: opts.signal,
  });
  if (!second.ok) await httpError(second, 'chat-requirements(pow)');
  const result = await second.json();
  sentinelCache.set(cacheKey, { data: result, expiresAt: Date.now() + SENTINEL_TTL_MS });
  return result;
}

export function requireToken(opts) {
  const { token } = identity(opts);
  if (!token) {
    throw new UpstreamError('This feature requires a logged-in ChatGPT account (set CHATGPT_TOKEN or CHATGPT_SESSION_FILE).', {
      status: 401,
      code: 'account_required',
      retryable: false,
    });
  }
  return token;
}

export function imageSize(buf) {
  if (buf.length > 24 && buf[0] === 0x89 && buf[1] === 0x50) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length > 10 && buf.toString('ascii', 0, 3) === 'GIF') return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return { width: 1024, height: 1024 };
}

export async function uploadFile(data, opts = {}) {
  requireToken(opts);
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const name = opts.name ?? 'file.png';
  const mimeType = opts.mimeType ?? 'image/png';
  const { prefix } = identity(opts);
  const sup = await chatRequirements(opts);

  const created = await req(opts, `${baseUrl(opts)}${prefix}/files`, {
    method: 'POST',
    headers: baseHeaders(opts, {
      'content-type': 'application/json',
      'openai-sentinel-chat-requirements-token': sup.token,
    }),
    body: JSON.stringify({
      file_name: name,
      file_size: buf.length,
      use_case: opts.useCase ?? 'multimodal',
    }),
    signal: opts.signal,
  });
  if (!created.ok) await httpError(created, 'files');
  const meta = await created.json();

  const put = await req(opts, meta.upload_url, {
    method: 'PUT',
    headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': mimeType },
    body: buf,
    signal: opts.signal,
  });
  if (!put.ok) await httpError(put, 'upload PUT');

  const fin = await req(opts, `${baseUrl(opts)}${prefix}/files/${meta.file_id}/uploaded`, {
    method: 'POST',
    headers: baseHeaders(opts, {
      'content-type': 'application/json',
      'openai-sentinel-chat-requirements-token': sup.token,
    }),
    body: '{}',
    signal: opts.signal,
  });
  if (!fin.ok) await httpError(fin, `files/${meta.file_id}/uploaded`);
  const done = await fin.json();
  const dims = imageSize(buf);

  return {
    fileId: meta.file_id,
    downloadUrl: done.download_url ?? null,
    name,
    mimeType,
    size: buf.length,
    width: opts.width ?? dims.width,
    height: opts.height ?? dims.height,
  };
}

export async function getFile(fileId, opts = {}) {
  const { prefix } = identity(opts);
  const clean = String(fileId).replace(/^(sediment|file-service):\/\//, '');
  const res = await req(opts, `${baseUrl(opts)}${prefix}/files/download/${clean}`, {
    headers: baseHeaders(opts),
    signal: opts.signal,
  });
  if (!res.ok) await httpError(res, 'files/download');
  return res.json();
}

export async function downloadFile(fileId, opts = {}) {
  const info = await getFile(fileId, opts);
  if (!info.download_url) {
    throw new UpstreamError('Upstream file has no download_url', { status: 502, code: 'download_unavailable' });
  }
  let target = info.download_url;
  let res = null;
  for (let hop = 0; hop < 4; hop += 1) {
    let validated;
    try {
      validated = await assertPublicHttpUrl(target, { allowPrivate: Boolean(opts.allowPrivateUrls) });
    } catch (error) {
      throw new UpstreamError(error.message, { status: 502, code: 'download_url_blocked', retryable: false });
    }
    const headers = { 'user-agent': opts.userAgent ?? UA };
    if (trustedDownloadHost(validated.hostname)) Object.assign(headers, baseHeaders(opts));
    res = await req(opts, validated.toString(), {
      headers,
      signal: opts.signal,
      redirect: 'manual',
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) throw new UpstreamError('Download redirect without location', { status: 502 });
      target = new URL(location, validated).toString();
      continue;
    }
    break;
  }
  if (!res) throw new UpstreamError('Download failed', { status: 502 });
  if (!res.ok) await httpError(res, 'download');
  return {
    buffer: Buffer.from(await res.arrayBuffer()),
    fileName: info.file_name ?? null,
    mimeType: info.mime_type ?? null,
    url: target,
  };
}

function buildUserMessage(input, images, attachments) {
  const norm = (item) => (typeof item === 'string' ? { fileId: item } : item);
  const message = { id: uuid(), author: { role: 'user' }, metadata: {} };
  const files = (attachments ?? []).map(norm);

  if (!images?.length && files.length) {
    message.content = { content_type: 'text', parts: [String(input)] };
    message.metadata.attachments = files.map((file) => ({
      id: file.fileId,
      name: file.name ?? 'file',
      mime_type: file.mimeType ?? 'application/octet-stream',
      size: file.size ?? null,
      status: 'uploaded',
    }));
    return message;
  }

  if (!images?.length) {
    message.content = { content_type: 'text', parts: [String(input)] };
    return message;
  }

  const parts = images.map((image) => {
    const part = {
      content_type: 'image_asset_pointer',
      asset_pointer: `file-service://${image.fileId}`,
    };
    if (image.size != null) part.size_bytes = image.size;
    if (image.width != null) part.width = image.width;
    if (image.height != null) part.height = image.height;
    return part;
  });
  if (input) parts.push(String(input));
  message.content = { content_type: 'multimodal_text', parts };
  message.metadata.attachments = images.map((image) => ({
    id: image.fileId,
    name: image.name ?? 'file.png',
    mime_type: image.mimeType ?? 'image/png',
    size: image.size ?? null,
  }));
  return message;
}

function buildBody(input, images, opts) {
  const body = {
    action: 'next',
    conversation_id: opts.conversationId ?? null,
    parent_message_id: opts.parentMessageId ?? uuid(),
    messages: [buildUserMessage(input, images, opts.attachments)],
    model: opts.model ?? 'auto',
    timezone_offset_min: opts.timezoneOffsetMin ?? 0,
    history_and_training_disabled: opts.historyAndTrainingDisabled ?? false,
    user_message_timestamp: Math.round(Date.now() / 1000),
  };

  if (opts.imageHints) {
    body.conversation_mode = opts.conversationMode ?? { kind: 'primary_assistant' };
    body.system_hints = ['picture_v2'];
  } else if (opts.conversationMode) {
    body.conversation_mode = opts.conversationMode;
  }
  if (opts.thinkingEffort) body.thinking_effort = opts.thinkingEffort;

  const tools = [];
  if (opts.webSearch || opts.search) tools.push({ type: 'web_search' });
  if (opts.deepResearch) tools.push({ type: 'connector', connector_id: 'connector_openai_deep_research' });
  for (const tool of opts.tools ?? []) tools.push(tool);
  if (tools.length) body.tools = tools;

  return body;
}

async function* sseLines(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    buffer = buffer.replace(/\r\n/g, '\n');
    let index;
    while ((index = buffer.indexOf('\n\n')) !== -1) {
      const event = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      const data = event
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (data) yield data;
    }
  }
  buffer = buffer.replace(/\r\n/g, '\n');
  const tail = buffer.trim();
  if (tail) {
    const data = tail
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .join('\n');
    if (data) yield data;
  }
}

function assetOf(part) {
  if (!part || typeof part === 'string') return null;
  if (part.content_type !== 'image_asset_pointer') return null;
  const pointer = part.asset_pointer;
  if (!pointer) return null;
  return {
    fileId: String(pointer).replace(/^(sediment|file-service):\/\//, ''),
    pointer,
    mimeType: part.mime_type ?? 'image/png',
    width: part.width ?? null,
    height: part.height ?? null,
    size: part.size_bytes ?? null,
  };
}

function longestOverlap(previous, next) {
  const max = Math.min(previous.length, next.length, 8000);
  for (let size = max; size > 0; size -= 1) {
    if (previous.endsWith(next.slice(0, size))) return size;
  }
  return 0;
}

function mergeSnapshots(parts) {
  let output = '';
  for (const part of parts) {
    if (!part) continue;
    if (!output) {
      output = part;
      continue;
    }
    if (part.startsWith(output)) {
      output = part;
      continue;
    }
    if (output.startsWith(part)) continue;
    output += part.slice(longestOverlap(output, part));
  }
  return output;
}

export class TurnState {
  constructor() {
    this.messages = new Map();
    this.order = [];
    this.conversationId = null;
    this.lastAssistantId = null;
    this.images = [];
    this.imageIds = new Set();
    this.sources = [];
    this.sourceIds = new Set();
    this.done = false;
  }
  addSource(url) {
    if (typeof url !== 'string' || !url) return;
    if (this.sourceIds.has(url)) return;
    this.sourceIds.add(url);
    this.sources.push(url);
  }

  apply(event) {
    if (!event || typeof event !== 'object') return;
    if (event.rate_limit || event.error?.code === 'rate_limited') {
      throw new UpstreamError('Upstream rate limit reached', { status: 429, code: 'rate_limit_error', retryable: true });
    }
    if (event.error) {
      throw new UpstreamError(event.error.message || JSON.stringify(event.error), {
        status: 502,
        code: event.error.code || 'upstream_error',
        retryable: false,
      });
    }
    if (event.conversation_id) this.conversationId = event.conversation_id;

    const message = event.message;
    if (!message) return;

    const id = message.id ?? null;
    const role = message.author?.role ?? 'assistant';
    if (id && role === 'assistant') this.lastAssistantId = id;

    let entry = id ? this.messages.get(id) : null;
    if (!entry) {
      entry = { id, role, text: '', thoughts: '', status: null };
      if (id) {
        this.messages.set(id, entry);
        this.order.push(id);
      }
    }
    entry.status = message.status ?? entry.status;

    const contentType = message.content?.content_type;
    const parts = message.content?.parts;

    if (Array.isArray(parts)) {
      const strings = parts.filter((part) => typeof part === 'string');
      if (contentType === 'thoughts') entry.thoughts = strings.join('');
      else if (role === 'assistant') entry.text = strings.join('');

      for (const part of parts) {
        const asset = assetOf(part);
        if (asset && !this.imageIds.has(asset.fileId)) {
          this.imageIds.add(asset.fileId);
          this.images.push(asset);
        }
      }
    }

    if (role === 'tool') {
      for (const url of message.metadata?.safe_urls ?? []) this.addSource(url);
      for (const match of JSON.stringify(message).matchAll(/"url":"([^"]+)"/g)) this.addSource(match[1]);
    }
    for (const ref of message.metadata?.content_references ?? []) {
      if (ref?.url) this.addSource(ref.url);
    }
    for (const citation of message.metadata?.citations ?? []) {
      if (citation?.url) this.addSource(citation.url);
    }

    if (
      message.status === 'finished_successfully' ||
      message.status === 'finished' ||
      message.end_turn === true
    ) {
      this.done = true;
    }
    if (message.status === 'rate_limited') {
      throw new UpstreamError('Upstream rate limit reached', { status: 429, code: 'rate_limit_error', retryable: true });
    }
  }

  get text() {
    const parts = [];
    for (const id of this.order) {
      const entry = this.messages.get(id);
      if (entry && entry.role === 'assistant' && entry.text) parts.push(entry.text);
    }
    return mergeSnapshots(parts);
  }

  get reasoning() {
    const parts = [];
    for (const id of this.order) {
      const entry = this.messages.get(id);
      if (entry && entry.role === 'assistant' && entry.thoughts) parts.push(entry.thoughts);
    }
    return mergeSnapshots(parts);
  }
}

export async function* streamConversation(input, images, opts = {}) {
  const { prefix } = identity(opts);
  const sup = await chatRequirements(opts);
  const headers = baseHeaders(opts, {
    'content-type': 'application/json',
    'openai-sentinel-chat-requirements-token': sup.token,
    accept: 'text/event-stream',
  });

  const send = () =>
    req(opts, `${baseUrl(opts)}${prefix}/f/conversation`, {
      method: 'POST',
      headers,
      body: JSON.stringify(buildBody(input, images, opts)),
      signal: opts.signal,
    });

  let res = await send();
  if (res.status === 401 || res.status === 403) {
    invalidateSentinel(opts);
    const fresh = await chatRequirements(opts);
    headers['openai-sentinel-chat-requirements-token'] = fresh.token;
    try {
      await res.body?.cancel();
    } catch {
      /* body already consumed */
    }
    res = await send();
  }
  if (!res.ok) await httpError(res, 'conversation');
  if (!res.body) throw new UpstreamError('Upstream returned an empty body', { code: 'empty_stream' });

  for await (const line of sseLines(res.body)) {
    if (line === '[DONE]') break;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    yield event;
  }
}

export async function postConversation(input, images, opts = {}) {
  const state = new TurnState();
  for await (const event of streamConversation(input, images, opts)) {
    state.apply(event);
  }
  const text = state.text;
  for (const match of text.matchAll(/https?:\/\/[^\s)\]>"']+/g)) state.addSource(match[0]);
  return {
    text,
    reasoning: state.reasoning,
    images: state.images,
    sources: state.sources,
    conversationId: state.conversationId,
    parentMessageId: state.lastAssistantId,
    done: state.done,
  };
}

export async function converse(input, opts = {}) {
  return postConversation(input, opts.images, opts);
}

export async function webSearch(query, opts = {}) {
  requireToken(opts);
  return postConversation(query, opts.images, { ...opts, search: true });
}

export async function deepResearch(query, opts = {}) {
  requireToken(opts);
  return postConversation(query, opts.images, { ...opts, deepResearch: true });
}

export async function generateImage(prompt, opts = {}) {
  requireToken(opts);
  const out = await postConversation(prompt, opts.images, { ...opts, imageHints: true });
  return { ...out, prompt };
}

export async function editImage(image, prompt, opts = {}) {
  requireToken(opts);
  let img = image;
  if (image && !image.fileId) {
    const buffer = Buffer.isBuffer(image) ? image : image.data ?? image.buffer;
    const name = image.name ?? 'image.png';
    const uploaded = await uploadFile(buffer, {
      ...opts,
      name,
      mimeType: image.mimeType ?? 'image/png',
      width: image.width,
      height: image.height,
    });
    img = {
      fileId: uploaded.fileId,
      name,
      mimeType: uploaded.mimeType,
      size: uploaded.size,
      width: uploaded.width,
      height: uploaded.height,
    };
  }
  const out = await postConversation(prompt, [img], { ...opts, imageHints: true });
  return { ...out, prompt };
}

const modelsCache = new Map();
const MODELS_TTL_MS = 5 * 60 * 1000;

export async function listModels(opts = {}) {
  const cacheKey = sentinelKey(opts);
  const cached = modelsCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const { prefix } = identity(opts);
  const res = await req(opts, `${baseUrl(opts)}${prefix}/models`, {
    headers: baseHeaders(opts),
    signal: opts.signal,
  });
  if (!res.ok) await httpError(res, 'models');
  const data = await res.json();
  modelsCache.set(cacheKey, { data, expiresAt: Date.now() + MODELS_TTL_MS });
  return data;
}

export function getPlan(opts = {}) {
  const token = (opts.accessToken ?? opts.token ?? process.env.CHATGPT_TOKEN ?? '').trim();
  if (!token) {
    return { guest: true, plan: null, planType: null, accountId: null, email: null, expiresAt: null, valid: false };
  }
  const part = token.split('.')[1];
  if (!part) return { guest: false, valid: false, error: 'token is not a JWT' };
  const pad = part.length % 4 ? '='.repeat(4 - (part.length % 4)) : '';
  let claims;
  try {
    claims = JSON.parse(Buffer.from(part + pad, 'base64url').toString('utf8'));
  } catch {
    return { guest: false, valid: false, error: 'token is not a JWT' };
  }
  const auth = claims['https://api.openai.com/auth'] ?? {};
  const profile = claims['https://api.openai.com/profile'] ?? {};
  const exp = claims.exp ? claims.exp * 1000 : null;
  return {
    guest: false,
    valid: !exp || exp > Date.now(),
    plan: auth.chatgpt_plan_type ?? null,
    planType: auth.chatgpt_plan_type ?? null,
    accountId: auth.chatgpt_account_id ?? null,
    userId: auth.chatgpt_user_id ?? claims.user?.id ?? null,
    email: profile.email ?? null,
    name: profile.name ?? null,
    expiresAt: exp,
    exp: claims.exp ?? null,
  };
}

export const endpoints = { BASE: DEFAULT_BASE, ANON, AUTHED };
export default {
  chatRequirements,
  converse,
  generateImage,
  editImage,
  uploadFile,
  downloadFile,
  getFile,
  getPlan,
  webSearch,
  deepResearch,
  listModels,
  endpoints,
};

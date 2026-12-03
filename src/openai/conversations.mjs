import crypto from 'node:crypto';
import { contentToText, normalizeRole } from './messages.mjs';

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

export function fingerprintMessage(message) {
  return sha256(
    JSON.stringify({
      role: normalizeRole(message?.role),
      content: message?.content ?? null,
      tool_calls: message?.tool_calls ?? null,
      tool_call_id: message?.tool_call_id ?? null,
      name: message?.name ?? null,
    }),
  );
}

export function threadKey(messages, { user = '' } = {}) {
  const system = (messages ?? [])
    .filter((message) => normalizeRole(message?.role) === 'system')
    .map((message) => contentToText(message.content))
    .join('\n');
  const firstUser = (messages ?? []).find((message) => normalizeRole(message?.role) === 'user');
  const firstText = firstUser ? contentToText(firstUser.content) : '';
  return sha256(`${user}\u0000${system}\u0000${firstText}`).slice(0, 40);
}

export function matchConversation(entry, messages) {
  if (!entry?.conversationId || !Array.isArray(entry.hashes) || !entry.hashes.length) return null;

  const hashes = (messages ?? []).map(fingerprintMessage);
  if (hashes.length <= entry.hashes.length) return null;

  for (let index = 0; index < entry.hashes.length; index += 1) {
    if (hashes[index] !== entry.hashes[index]) return null;
  }

  return { delta: messages.slice(entry.hashes.length), hashes };
}

export class ConversationStore {
  constructor({ ttlMs = 3600000, max = 500 } = {}) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    return entry;
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { ...value, updatedAt: Date.now() });
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
  }

  delete(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  get size() {
    return this.map.size;
  }
}

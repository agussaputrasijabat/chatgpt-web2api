import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { contentToText, normalizeRole } from './messages.mjs';

/**
 * One conversation in the client, one conversation in ChatGPT.
 *
 * The client names its conversation with `<conversation_id>...</conversation_id>` in a system
 * message. Routers in between may drop headers and body fields, but they leave the prompt alone.
 * Unlike the history match in conversations.mjs, this survives a history that changes: results of
 * earlier tool calls may be updated, old turns may be left out, and an answer may be asked again.
 */

const MARKER = /<conversation_id>\s*([A-Za-z0-9_-]{16,128})\s*<\/conversation_id>/g;
const MAX_TURNS = 60;
const MAX_RESULTS = 200;
const DISTINCT_LENGTH = 60;

const digest = (value) => crypto.createHash('sha256').update(value).digest('hex').slice(0, 24);

/**
 * Reads the conversation id and removes it, so the model never sees it. More than one id counts as
 * none, so text that ends up in a system prompt cannot move the client to another conversation.
 */
export function takeConversationId(messages) {
  const ids = new Set();
  const strip = (text) => {
    const rest = text.replace(MARKER, (_, found) => {
      ids.add(found);
      return '';
    });
    return rest === text ? text : rest.trimEnd();
  };

  const cleaned = (messages ?? []).map((message) => {
    if (normalizeRole(message?.role) !== 'system' || message.content == null) return message;
    if (typeof message.content === 'string') return { ...message, content: strip(message.content) };
    if (!Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((part) => {
        if (typeof part === 'string') return strip(part);
        return typeof part?.text === 'string' ? { ...part, text: strip(part.text) } : part;
      }),
    };
  });
  return { id: ids.size === 1 ? [...ids][0] : null, messages: cleaned };
}

/** What a conversation is stored under. Clients with different API keys never share one. */
export function sessionKey(id, apiKey) {
  return crypto.createHash('sha256').update(JSON.stringify([apiKey, id])).digest('hex');
}

/** What an answer looks like when the client sends it back. */
function answerHash({ content, tool_calls: calls }) {
  return digest(JSON.stringify([contentToText(content).trim(), (calls ?? []).map((call) => call?.id ?? null)]));
}

/** What an answer replied to, and the answer before that. Null where the history does not say. */
function contextOf(before) {
  const asked = before.findLast((message) => ['user', 'tool'].includes(normalizeRole(message?.role)));
  const after = before.findLast((message) => message?.role === 'assistant');
  return {
    // A tool result may change later on, its call id does not.
    asked: asked ? digest(asked.tool_call_id ? `call ${asked.tool_call_id}` : contentToText(asked.content).trim()) : null,
    after: after ? answerHash(after) : null,
  };
}

/**
 * Where an answer is among the turns, or -1. Short ones such as "Done." come up more than once, and
 * other models say them too, so they only count in the same context. Others are recognised without
 * it, because a client may shorten what came before.
 */
function findTurn(turns, answer, before) {
  const hash = answerHash(answer);
  const { asked, after } = contextOf(before);
  const exact = turns.findLastIndex(
    (turn) => turn.hash === hash && (asked ?? turn.asked) === turn.asked && (after ?? turn.after) === turn.after,
  );
  const distinct = answer.tool_calls?.length || contentToText(answer.content).trim().length >= DISTINCT_LENGTH;
  return exact < 0 && distinct ? turns.findLastIndex((turn) => turn.hash === hash) : exact;
}

function toolResults(messages) {
  return messages
    .filter((message) => normalizeRole(message?.role) === 'tool' && message.tool_call_id)
    .slice(-MAX_RESULTS);
}

const callKey = (message) => digest(String(message.tool_call_id));

const resultHash = (message) => digest(contentToText(message.content));

/** The tool results a ChatGPT conversation had seen by the last of these turns. */
const seenResults = (turns, conversationId) =>
  Object.assign({}, ...turns.filter((turn) => turn.conversationId === conversationId).map((turn) => turn.results));

/**
 * Finds the last answer ChatGPT gave in this conversation and what came after it.
 * Null when there is nothing to build on.
 */
export function resumeSession(entry, messages) {
  if (!entry?.turns?.length) return null;

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== 'assistant') continue;
    const before = messages.slice(0, index);
    const position = findTurn(entry.turns, messages[index], before);
    if (position < 0) continue;
    const delta = messages.slice(index + 1);
    if (!delta.length) return null;
    const { conversationId, messageId, accountId } = entry.turns[position];
    const seen = seenResults(entry.turns.slice(0, position + 1), conversationId);
    return {
      conversationId,
      parentMessageId: messageId,
      accountId,
      delta,
      updates: toolResults(before).filter((message) => {
        const last = seen[callKey(message)];
        return last !== undefined && last !== resultHash(message);
      }),
    };
  }
  return null;
}

/** The entry to keep after an answer. `messages` is what the client sent, `answer` what it got. */
export function rememberAnswer(entry, messages, answer, { conversationId, parentMessageId, accountId = null }) {
  const turns = [...(entry?.turns ?? [])];
  const seen = seenResults(turns, conversationId);
  const current = Object.fromEntries(toolResults(messages).map((message) => [callKey(message), resultHash(message)]));
  // Only what is new, so a long conversation does not store every result with every turn.
  const results = Object.fromEntries(Object.entries(current).filter(([id, hash]) => seen[id] !== hash));
  turns.push({ hash: answerHash(answer), ...contextOf(messages), conversationId, messageId: parentMessageId, accountId, results });

  if (turns.length > MAX_TURNS) {
    const { results: old, conversationId: from } = turns.shift();
    const next = turns.findIndex((turn) => turn.conversationId === from);
    // What the client still sends must stay known, or a later change would go unnoticed.
    const kept = Object.fromEntries(Object.entries(old).filter(([id]) => id in current));
    if (next >= 0) turns[next] = { ...turns[next], results: { ...kept, ...turns[next].results } };
  }
  return { turns };
}

/** Kept on disk, so a restart does not split a conversation. Holds ids and hashes, no text. */
export class SessionStore {
  constructor({ file = '', ttlMs = 90 * 86_400_000, max = 500, log = null } = {}) {
    this.file = file;
    this.ttlMs = ttlMs;
    this.max = max;
    this.log = log;
    this.map = new Map();
    this.load();
  }

  load() {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const entries = Object.entries(JSON.parse(fs.readFileSync(this.file, 'utf8')));
      this.map = new Map(entries.filter(([, entry]) => Array.isArray(entry?.turns)));
    } catch (error) {
      this.log?.warn?.(`conversations could not be read, starting without them: ${error.message}`);
    }
  }

  save() {
    if (!this.file) return;
    try {
      const temp = `${this.file}.tmp`;
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(this.map)), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (error) {
      // The answer itself went fine. Only a restart would now start a new conversation.
      this.log?.warn?.(`conversations could not be saved: ${error.message}`);
    }
  }

  get(id) {
    const entry = this.map.get(id);
    return entry && Date.now() - entry.updatedAt <= this.ttlMs ? entry : null;
  }

  set(id, entry) {
    this.map.delete(id);
    this.map.set(id, { ...entry, updatedAt: Date.now() });
    for (const [key, { updatedAt }] of this.map) {
      if (this.map.size <= this.max && Date.now() - updatedAt <= this.ttlMs) break;
      this.map.delete(key);
    }
    this.save();
  }
}

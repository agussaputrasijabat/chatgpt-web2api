import { describe, expect, test } from 'bun:test';
import {
  ConversationStore,
  fingerprintMessage,
  matchConversation,
  threadKey,
} from '../src/openai/conversations.mjs';
import { buildDeltaConversation } from '../src/openai/messages.mjs';

const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });

describe('conversation identity', () => {
  test('is stable for the same system and first user message', () => {
    const messages = [{ role: 'system', content: 'S' }, user('hello'), assistant('hi'), user('again')];
    expect(threadKey(messages)).toBe(threadKey(messages));
  });

  test('differs for a different first user message', () => {
    expect(threadKey([user('one')])).not.toBe(threadKey([user('two')]));
  });

  test('uses the client user id when provided', () => {
    const messages = [user('same')];
    expect(threadKey(messages, { user: 'a' })).not.toBe(threadKey(messages, { user: 'b' }));
  });
});

describe('conversation matching', () => {
  const history = [user('first'), assistant('answer')];
  const entry = { conversationId: 'conv-1', parentMessageId: 'msg-1', hashes: history.map(fingerprintMessage) };

  test('returns the appended messages as the delta', () => {
    const incoming = [...history, user('second')];
    const match = matchConversation(entry, incoming);
    expect(match).not.toBeNull();
    expect(match.delta).toEqual([user('second')]);
  });

  test('rejects a diverged history', () => {
    const incoming = [user('first'), assistant('different'), user('second')];
    expect(matchConversation(entry, incoming)).toBeNull();
  });

  test('rejects a request with nothing new', () => {
    expect(matchConversation(entry, history)).toBeNull();
  });

  test('ignores extra client fields on echoed messages', () => {
    const incoming = [{ ...history[0], extra: 1 }, { ...history[1], provider: 'x' }, user('second')];
    expect(matchConversation(entry, incoming)).not.toBeNull();
  });
});

describe('conversation store', () => {
  test('stores, evicts and expires entries', () => {
    const store = new ConversationStore({ ttlMs: 50, max: 2 });
    store.set('a', { conversationId: 'a' });
    store.set('b', { conversationId: 'b' });
    store.set('c', { conversationId: 'c' });
    expect(store.size).toBe(2);
    expect(store.get('a')).toBeNull();

    store.set('d', { conversationId: 'd' });
    return new Promise((resolve) => {
      setTimeout(() => {
        expect(store.get('d')).toBeNull();
        resolve();
      }, 80);
    });
  });
});

describe('delta prompt', () => {
  test('renders only new user and tool messages', () => {
    const history = [
      user('initial'),
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
    ];
    const delta = [user('follow up'), { role: 'tool', tool_call_id: 'call_1', content: '{"phase":2}' }];
    const { prompt, images } = buildDeltaConversation(delta, history);
    expect(prompt).toContain('follow up');
    expect(prompt).toContain('<tool_result name="read" call_id="call_1">');
    expect(prompt).not.toContain('initial');
    expect(images).toEqual([]);
  });
});

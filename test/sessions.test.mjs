import { afterAll, describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rememberAnswer, resumeSession, sessionKey, SessionStore, takeConversationId } from '../src/openai/sessions.mjs';
import { buildDeltaConversation } from '../src/openai/messages.mjs';
import { prepareTurn } from '../src/openai/service.mjs';

const ID = 'ses_0123456789abcdef';
const system = { role: 'system', content: 'Rules' };
const user = (content) => ({ role: 'user', content });
const assistant = (content) => ({ role: 'assistant', content });
const call = (id) => ({
  role: 'assistant',
  content: null,
  tool_calls: [{ id, type: 'function', function: { name: 'propose', arguments: '{}' } }],
});
const result = (id, content) => ({ role: 'tool', tool_call_id: id, content });

/** Plays a conversation the way the route does. Every answer gets the next message id. */
function play(steps) {
  let entry = null;
  steps.forEach(([messages, answer], index) => {
    entry = rememberAnswer(entry, messages, answer, {
      conversationId: 'conv',
      parentMessageId: `msg-${index + 1}`,
      accountId: 'session',
    });
  });
  return entry;
}

describe('conversation id in the prompt', () => {
  test('is read and removed from system messages', () => {
    const { id, messages } = takeConversationId([
      { role: 'system', content: `Rules\n\n<conversation_id>${ID}</conversation_id>` },
      user('hi'),
    ]);
    expect(id).toBe(ID);
    expect(messages).toEqual([system, user('hi')]);
  });

  test('works with content parts and the developer role', () => {
    const { id, messages } = takeConversationId([
      { role: 'developer', content: [{ type: 'text', text: `Rules <conversation_id>${ID}</conversation_id>` }] },
    ]);
    expect(id).toBe(ID);
    expect(messages[0].content[0].text).toBe('Rules');
  });

  test('is ignored in anything a user or a tool says', () => {
    const messages = [system, user(`<conversation_id>${ID}</conversation_id>`)];
    expect(takeConversationId(messages)).toEqual({ id: null, messages });
  });

  test('counts as none when there are two', () => {
    const { id, messages } = takeConversationId([
      { role: 'system', content: `<conversation_id>${ID}</conversation_id>\nRules\n<conversation_id>ses_from_a_web_page</conversation_id>` },
    ]);
    expect(id).toBeNull();
    expect(messages[0].content).not.toContain('conversation_id');
  });

  test('is stored per API key', () => {
    expect(sessionKey(ID, 'a')).not.toBe(sessionKey(ID, 'b'));
    expect(sessionKey(ID, 'a')).not.toContain(ID);
  });

  test('leaves other prompts exactly as they are', () => {
    const messages = [{ role: 'system', content: 'Rules \n' }];
    expect(takeConversationId(messages)).toEqual({ id: null, messages });
  });
});

describe('resuming a session', () => {
  const first = [system, user('one')];
  const second = [...first, assistant('first answer'), user('two')];
  const entry = play([
    [first, assistant('first answer')],
    [second, assistant('second answer')],
  ]);

  test('sends only what came after the last answer', () => {
    const resume = resumeSession(entry, [...second, assistant('second answer'), user('three')]);
    expect(resume).toMatchObject({ conversationId: 'conv', parentMessageId: 'msg-2', accountId: 'session' });
    expect(resume.delta).toEqual([user('three')]);
    expect(resume.updates).toEqual([]);
  });

  test('survives a history that lost its beginning and got a new system prompt', () => {
    const resume = resumeSession(entry, [{ role: 'system', content: 'Other rules' }, assistant('second answer'), user('three')]);
    expect(resume.parentMessageId).toBe('msg-2');
  });

  test('branches off where an answer is asked again', () => {
    const resume = resumeSession(entry, second);
    expect(resume.parentMessageId).toBe('msg-1');
    expect(resume.delta).toEqual([user('two')]);
  });

  test('brings along what another model answered in between', () => {
    const resume = resumeSession(entry, [...second, assistant('second answer'), user('three'), assistant('from elsewhere'), user('four')]);
    expect(resume.parentMessageId).toBe('msg-2');
    expect(resume.delta).toEqual([user('three'), assistant('from elsewhere'), user('four')]);
    expect(buildDeltaConversation(resume.delta, second).prompt).toContain('[assistant]\nfrom elsewhere');
  });

  test('starts over when nothing is familiar', () => {
    expect(resumeSession(entry, [system, user('other')])).toBeNull();
    expect(resumeSession(entry, [...second, assistant('second answer')])).toBeNull();
    expect(resumeSession(null, second)).toBeNull();
  });

  test('tells two answers with the same text apart', () => {
    const one = [system, user('one')];
    const two = [...one, assistant('Done.'), user('two')];
    const session = play([
      [one, assistant('Done.')],
      [two, assistant('Done.')],
    ]);
    expect(resumeSession(session, two).parentMessageId).toBe('msg-1');
    expect(resumeSession(session, [...two, assistant('Done.'), user('three')]).parentMessageId).toBe('msg-2');
  });

  test('does not take the same short answer of another model for its own', () => {
    const one = [system, user('one')];
    const session = play([[one, assistant('Okay.')]]);
    const later = [...one, assistant('Okay.'), user('two'), assistant('Okay.'), user('three')];
    expect(resumeSession(session, later)).toMatchObject({ parentMessageId: 'msg-1', delta: later.slice(3) });
  });

  test('finds the latest of the same short answers when the history starts with it', () => {
    const one = [system, user('one')];
    const two = [...one, assistant('Okay.'), user('two')];
    const three = [...two, assistant('Something else'), user('three')];
    const session = play([
      [one, assistant('Okay.')],
      [two, assistant('Something else')],
      [three, assistant('Okay.')],
    ]);
    expect(resumeSession(session, [system, user('three'), assistant('Okay.'), user('four')]).parentMessageId).toBe('msg-3');
    expect(resumeSession(session, [system, assistant('Okay.'), user('four')]).parentMessageId).toBe('msg-3');
  });

  test('recognises a long answer when the question before it was shortened', () => {
    const long = assistant('A longer answer that nobody else would give in exactly these words.');
    const session = play([[[system, user('one [photo]')], long]]);
    expect(resumeSession(session, [system, user('one'), long, user('two')]).parentMessageId).toBe('msg-1');
  });

  test('is not thrown off by another request with the same id', () => {
    const asked = [system, user('one')];
    const session = rememberAnswer(play([[asked, assistant('Answer')]]), [system, user('Give this a title')], assistant('Title'), {
      conversationId: 'title',
      parentMessageId: 'msg-t',
    });
    expect(resumeSession(session, [...asked, assistant('Answer'), user('two')])).toMatchObject({
      conversationId: 'conv',
      parentMessageId: 'msg-1',
    });
  });

  test('still notices a change after many turns', () => {
    let messages = [system, user('one'), call('call_1'), result('call_1', 'pending')];
    const steps = [];
    for (let index = 0; index < 70; index += 1) {
      const answer = assistant(`answer ${index}`);
      steps.push([messages, answer]);
      messages = [...messages, answer, user(`question ${index}`)];
    }
    const session = play(steps);
    expect(session.turns.length).toBe(60);
    const saved = messages.map((message) => (message.role === 'tool' ? result('call_1', 'saved') : message));
    expect(resumeSession(session, saved).updates).toEqual([result('call_1', 'saved')]);
  });

  test('tells which earlier tool results changed', () => {
    const asked = [system, user('one')];
    const answered = [...asked, call('call_1'), result('call_1', 'pending')];
    const session = play([
      [asked, call('call_1')],
      [answered, assistant('Card is ready')],
    ]);
    const later = [...asked, call('call_1'), result('call_1', 'saved'), assistant('Card is ready'), user('two')];
    const resume = resumeSession(session, later);
    expect(resume.updates).toEqual([result('call_1', 'saved')]);
    const { prompt } = buildDeltaConversation(resume.delta, later, {
      repeatInstructions: true,
      toolInstructions: '# Tools',
      updates: resume.updates,
    });
    expect(prompt).toContain('<tool_result name="propose" call_id="call_1">\nsaved');
    expect(prompt.indexOf('Rules')).toBeLessThan(prompt.indexOf('# Tools'));
    expect(prompt.indexOf('# Tools')).toBeLessThan(prompt.indexOf('saved'));
    expect(prompt.endsWith('two')).toBe(true);

    // The next message knows the change. Asking this one again starts before it, so it comes along.
    const next = rememberAnswer(session, later, assistant('Saved'), { conversationId: 'conv', parentMessageId: 'msg-3' });
    expect(resumeSession(next, [...later, assistant('Saved'), user('three')]).updates).toEqual([]);
    expect(resumeSession(next, later)).toMatchObject({ parentMessageId: 'msg-2', updates: [result('call_1', 'saved')] });
  });
});

describe('delta prompt with tools', () => {
  test('does not repeat the instructions behind a tool result', () => {
    const history = [system, user('one'), call('call_1'), result('call_1', 'done')];
    const options = { repeatInstructions: true, toolInstructions: '# Tools' };
    expect(buildDeltaConversation([result('call_1', 'done')], history, options).prompt).not.toContain('# Tools');
    expect(buildDeltaConversation([user('two')], history, options).prompt).toContain('# Tools');
  });
});

describe('session store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-web2api-sessions-'));
  const file = path.join(dir, 'conversations.json');
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = { turns: [{ hash: 'h', conversationId: 'conv', messageId: 'm', results: {} }] };

  test('is still there after a restart', () => {
    new SessionStore({ file }).set(ID, entry);
    expect(new SessionStore({ file }).get(ID)).toMatchObject(entry);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  test('drops the oldest and the expired', async () => {
    const store = new SessionStore({ max: 2, ttlMs: 40 });
    for (const id of ['a', 'b', 'c']) store.set(id, entry);
    expect([store.get('a'), store.get('c')?.turns.length]).toEqual([null, 1]);
    await Bun.sleep(60);
    expect(store.get('c')).toBeNull();
  });

  test('starts empty when the file is damaged', () => {
    fs.writeFileSync(file, '{');
    expect(new SessionStore({ file }).get(ID)).toBeNull();
  });
});

describe('prompt budget', () => {
  const ctx = {
    config: { maxPromptChars: 4000, maxToolResultChars: 20000, defaultModel: 'auto', toolsEnabled: true, modelMap: {} },
    pool: { size: 0 },
  };
  const tool = { type: 'function', function: { name: 'propose', description: 'x'.repeat(1500), parameters: { type: 'object', properties: {} } } };

  test('leaves out the repeated instructions before it gives up the conversation', () => {
    const messages = [{ role: 'system', content: 'Rules '.repeat(300) }, user('one'), assistant('Answer'), user('q'.repeat(1500))];
    const prepared = prepareTurn(ctx, { messages, model: 'auto', tools: [tool], deltaMessages: messages.slice(3) });
    expect(prepared.usedDelta).toBe(true);
    expect(prepared.prompt).toContain('qqq');
    expect(prepared.prompt).not.toContain('Rules');
  });
});

import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertPublicHttpUrl, isPrivateIp } from '../src/lib/net-guard.mjs';
import { signFileQuery, verifyFileQuery } from '../src/lib/sign.mjs';
import { FileStore } from '../src/lib/store.mjs';
import { createToolParser, normalizeFunctions } from '../src/openai/tools.mjs';

describe('ssrf guard', () => {
  test('identifies private and reserved ranges', () => {
    for (const ip of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '::1', 'fc00::1', 'fe80::1']) {
      expect(isPrivateIp(ip)).toBe(true);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111']) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });

  test('rejects private hosts and non-http schemes', async () => {
    await expect(assertPublicHttpUrl('http://127.0.0.1/x')).rejects.toThrow();
    await expect(assertPublicHttpUrl('http://169.254.169.254/latest/meta-data')).rejects.toThrow();
    await expect(assertPublicHttpUrl('http://localhost/x')).rejects.toThrow();
    await expect(assertPublicHttpUrl('http://[::1]/x')).rejects.toThrow();
    await expect(assertPublicHttpUrl('file:///etc/passwd')).rejects.toThrow();
  });

  test('allows a public ip literal without dns', async () => {
    const url = await assertPublicHttpUrl('https://93.184.216.34/asset.png');
    expect(url.hostname).toBe('93.184.216.34');
  });

  test('allowPrivate bypasses the check explicitly', async () => {
    const url = await assertPublicHttpUrl('http://127.0.0.1:8787/v1/files/x/content', { allowPrivate: true });
    expect(url.port).toBe('8787');
  });
});

describe('signed url hardening', () => {
  test('malformed signatures return false instead of throwing', () => {
    const exp = String(Math.floor(Date.now() / 1000) + 60);
    expect(verifyFileQuery('file-abc', exp, 'zzzz')).toBe(false);
    expect(verifyFileQuery('file-abc', exp, 'a'.repeat(31))).toBe(false);
    expect(verifyFileQuery('file-abc', exp, undefined)).toBe(false);
  });

  test('rejects far-future expiry', () => {
    const exp = String(Math.floor(Date.now() / 1000) + 30 * 86400);
    expect(verifyFileQuery('file-abc', exp, 'a'.repeat(32))).toBe(false);
  });
});

describe('file store hardening', () => {
  test('rejects traversal ids', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'c2a-store-'));
    const store = new FileStore(dir);
    expect(() => store.filePath('../../etc/passwd')).toThrow();
    expect(() => store.filePath('file-..%2f..')).toThrow();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('tool parser hardening', () => {
  const functions = normalizeFunctions([
    {
      type: 'function',
      function: {
        name: 'get_weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    },
  ]);

  test('does not emit calls for undeclared tool names', () => {
    const parser = createToolParser({ functions });
    const result = parser.parse('<tool_call>{"name":"rm_rf","arguments":{"path":"/"}}</tool_call>');
    expect(result.calls).toHaveLength(0);
    expect(result.text).toContain('rm_rf');
  });

  test('does not truncate a prose mention of the tag', () => {
    const parser = createToolParser({ functions });
    const result = parser.parse('Write `<tool_call>` to invoke.\nMore text after.');
    expect(result.text).toContain('More text after.');
  });

  test('strips chatgpt cite tags', () => {
    const parser = createToolParser({ functions });
    const result = parser.parse('Headline here. <Cite ref="turn123news1"/> More text.');
    expect(result.text).not.toContain('Cite');
    expect(result.text).toContain('Headline here.');
  });

  test('holds an unclosed escape block instead of streaming it', () => {
    const parser = createToolParser({ functions });
    expect(parser.parse('Hi <escape>secret').text).toBe('Hi');
    const final = parser.parse('Hi <escape>secret</escape> there');
    expect(final.text).not.toContain('secret');
    expect(final.text).toContain('there');
  });
});

import { describe, expect, test } from 'bun:test';
import { signFileQuery, verifyFileQuery } from '../src/lib/sign.mjs';

describe('signed file urls', () => {
  test('accepts a valid signature for the same file', () => {
    const params = new URLSearchParams(signFileQuery('file-abc', 60));
    expect(verifyFileQuery('file-abc', params.get('exp'), params.get('sig'))).toBe(true);
  });

  test('rejects a signature for another file', () => {
    const params = new URLSearchParams(signFileQuery('file-abc', 60));
    expect(verifyFileQuery('file-other', params.get('exp'), params.get('sig'))).toBe(false);
  });

  test('rejects an expired signature', () => {
    const params = new URLSearchParams(signFileQuery('file-abc', -10));
    expect(verifyFileQuery('file-abc', params.get('exp'), params.get('sig'))).toBe(false);
  });

  test('rejects a tampered expiry', () => {
    const params = new URLSearchParams(signFileQuery('file-abc', 60));
    expect(verifyFileQuery('file-abc', String(Number(params.get('exp')) + 1000), params.get('sig'))).toBe(false);
  });
});

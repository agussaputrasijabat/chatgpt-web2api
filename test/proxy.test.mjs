import { describe, expect, test } from 'bun:test';
import { ProxyPool, maskProxyUrl } from '../src/proxy.mjs';

function makePool(size, extra = {}) {
  const proxies = Array.from({ length: size }, (_, index) => ({
    id: `p${index + 1}`,
    label: `p${index + 1}`,
    url: `http://127.0.0.1:${9000 + index}`,
  }));
  return new ProxyPool({ proxies, ...extra });
}

describe('proxy pool', () => {
  test('round-robins across proxies', () => {
    const pool = makePool(3);
    expect([pool.pick().id, pool.pick().id, pool.pick().id, pool.pick().id]).toEqual(['p1', 'p2', 'p3', 'p1']);
  });

  test('skips excluded proxies', () => {
    const pool = makePool(3);
    const first = pool.pick();
    const second = pool.pick(null, new Set([first.id]));
    expect(second.id).not.toBe(first.id);
  });

  test('random strategy stays inside the pool', () => {
    const pool = makePool(3, { strategy: 'random' });
    const seen = new Set();
    for (let index = 0; index < 30; index += 1) seen.add(pool.pick().id);
    expect(seen.size).toBeGreaterThan(1);
    expect([...seen].every((id) => ['p1', 'p2', 'p3'].includes(id))).toBe(true);
  });

  test('sticky account keeps the same proxy', () => {
    const pool = makePool(3, { stickyAccount: true });
    const first = pool.pick('account-1');
    const second = pool.pick('account-1');
    const third = pool.pick('account-1');
    expect(second.id).toBe(first.id);
    expect(third.id).toBe(first.id);
  });

  test('sticky account spreads different accounts', () => {
    const pool = makePool(3, { stickyAccount: true });
    const ids = new Set([pool.pick('a').id, pool.pick('b').id, pool.pick('c').id]);
    expect(ids.size).toBe(3);
  });

  test('penalized proxies are cooled down', () => {
    const pool = makePool(2);
    const first = pool.pick();
    pool.penalize(first, 60000);
    const second = pool.pick();
    expect(second.id).not.toBe(first.id);
    expect(pool.describe().find((entry) => entry.id === first.id).healthy).toBe(false);
  });

  test('rewards reset failure counters', () => {
    const pool = makePool(1);
    const proxy = pool.pick();
    pool.penalize(proxy, 1000);
    pool.reward(proxy);
    expect(pool.describe()[0].failures).toBe(0);
  });

  test('mask hides credentials', () => {
    const masked = maskProxyUrl('http://user:secret@proxy.example.com:8080');
    expect(masked).not.toContain('user');
    expect(masked).not.toContain('secret');
    expect(masked).toContain('proxy.example.com');
  });

  test('empty pool returns null', () => {
    const pool = new ProxyPool({ proxies: [] });
    expect(pool.pick()).toBeNull();
    expect(pool.describe()).toEqual([]);
  });
});

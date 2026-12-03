export function maskProxyUrl(value) {
  try {
    const url = new URL(value);
    if (url.username) url.username = '***';
    if (url.password) url.password = '***';
    return url.toString();
  } catch {
    return 'invalid';
  }
}

export class ProxyPool {
  constructor({ proxies = [], strategy = 'round-robin', stickyAccount = false } = {}) {
    this.entries = proxies.map((proxy, index) => ({
      id: proxy.id ?? `proxy-${index + 1}`,
      label: proxy.label ?? proxy.id ?? `proxy-${index + 1}`,
      url: proxy.url,
      masked: maskProxyUrl(proxy.url),
      index,
      cooldownUntil: 0,
      failures: 0,
      uses: 0,
    }));
    this.strategy = strategy === 'random' ? 'random' : 'round-robin';
    this.stickyAccount = Boolean(stickyAccount);
    this.cursor = 0;
    this.affinity = new Map();
  }

  get size() {
    return this.entries.length;
  }

  pick(accountId = null, exclude = new Set()) {
    if (!this.entries.length) return null;

    const candidates = this.entries.filter((entry) => !exclude.has(entry.id));
    if (!candidates.length) return null;

    if (this.stickyAccount && accountId) {
      const boundIndex = this.affinity.get(accountId);
      const bound = boundIndex != null ? this.entries[boundIndex] : null;
      if (bound && !exclude.has(bound.id) && bound.cooldownUntil <= Date.now()) {
        bound.uses += 1;
        return bound;
      }
    }

    const now = Date.now();
    const healthy = candidates.filter((entry) => entry.cooldownUntil <= now);

    let chosen;
    if (!healthy.length) {
      chosen = [...candidates].sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
    } else if (this.strategy === 'random') {
      chosen = healthy[Math.floor(Math.random() * healthy.length)];
    } else {
      for (let offset = 0; offset < this.entries.length; offset += 1) {
        const entry = this.entries[(this.cursor + offset) % this.entries.length];
        if (entry.cooldownUntil <= now && !exclude.has(entry.id)) {
          chosen = entry;
          break;
        }
      }
      if (!chosen) chosen = healthy[0];
      this.cursor = (chosen.index + 1) % this.entries.length;
    }

    if (this.stickyAccount && accountId) this.affinity.set(accountId, chosen.index);
    chosen.uses += 1;
    return chosen;
  }

  penalize(proxy, ms = 30000) {
    if (!proxy) return;
    proxy.cooldownUntil = Date.now() + Math.max(1000, ms);
    proxy.failures += 1;
  }

  reward(proxy) {
    if (!proxy) return;
    proxy.failures = 0;
    proxy.cooldownUntil = 0;
  }

  describe() {
    const now = Date.now();
    return this.entries.map((entry) => ({
      id: entry.id,
      label: entry.label,
      healthy: entry.cooldownUntil <= now,
      cooling_down: entry.cooldownUntil > now,
      cooldown_seconds: entry.cooldownUntil > now ? Math.ceil((entry.cooldownUntil - now) / 1000) : 0,
      failures: entry.failures,
      uses: entry.uses,
    }));
  }
}

export function proxyCooldownFor(error) {
  if (error?.status === 403 || error?.status === 407 || error?.status === 451) return 120000;
  if (error?.status >= 500) return 60000;
  return 30000;
}

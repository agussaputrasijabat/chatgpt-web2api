import fs from 'node:fs';
import { getPlan } from './upstream/chatgpt.mjs';

function normalizeStaticAccounts(raw) {
  if (!raw?.trim()) return [];
  const text = raw.trim();
  const accounts = [];

  if (text.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new Error(`CHATGPT_ACCOUNTS is not valid JSON: ${error.message}`);
    }
    for (const item of parsed) {
      if (!item?.token) continue;
      accounts.push({
        label: item.label || `acct-${accounts.length + 1}`,
        token: String(item.token),
        accountId: item.accountId || item.account_id || null,
      });
    }
    return accounts;
  }

  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (!value || value.startsWith('#')) continue;
    const parts = value.split('|').map((part) => part.trim());
    let label = null;
    let token = null;
    let accountId = null;
    if (parts.length >= 3) [label, token, accountId] = parts;
    else if (parts.length === 2) [token, accountId] = parts;
    else [token] = parts;
    if (!token) continue;
    accounts.push({ label: label || `acct-${accounts.length + 1}`, token, accountId: accountId || null });
  }
  return accounts;
}

function readSession(file) {
  const stat = fs.statSync(file);
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const token = raw.accessToken || raw.access_token || raw.token || '';
  if (!token) throw new Error('session file has no accessToken');
  const accountId = raw.account?.id || raw.account_id || raw.accountId || null;
  return { token, accountId, mtimeMs: stat.mtimeMs, email: raw.user?.email || null, expires: raw.expires || null };
}

export class AccountPool {
  constructor({ accounts = [], sessionFile = '' } = {}) {
    this.staticAccounts = accounts.map((account, index) => ({
      id: `env-${index + 1}`,
      label: account.label || `acct-${index + 1}`,
      token: account.token,
      accountId: account.accountId || null,
      source: 'env',
      cooldownUntil: 0,
      failures: 0,
    }));
    this.sessionFile = sessionFile || '';
    this.sessionAccount = null;
    this.sessionError = null;
    this.cursor = 0;
    this.reloadSession();
  }

  reloadSession(force = false) {
    if (!this.sessionFile) return;
    let stat;
    try {
      stat = fs.statSync(this.sessionFile);
    } catch {
      if (force) this.sessionError = `session file not found: ${this.sessionFile}`;
      return;
    }
    if (!force && this.sessionAccount && stat.mtimeMs === this.sessionAccount.mtimeMs) return;
    try {
      const session = readSession(this.sessionFile);
      this.sessionAccount = {
        id: 'session',
        label: 'session',
        token: session.token,
        accountId: session.accountId,
        source: 'session',
        cooldownUntil: 0,
        failures: 0,
        mtimeMs: session.mtimeMs,
        email: session.email,
        expires: session.expires,
      };
      this.sessionError = null;
    } catch (error) {
      this.sessionError = error.message;
    }
  }

  list() {
    this.reloadSession();
    const seen = new Set();
    const accounts = [];
    for (const account of [this.sessionAccount, ...this.staticAccounts]) {
      if (!account) continue;
      if (seen.has(account.token)) continue;
      seen.add(account.token);
      accounts.push(account);
    }
    return accounts;
  }

  get size() {
    return this.list().length;
  }

  find(id) {
    return this.list().find((account) => account.id === id) ?? null;
  }

  pick(exclude = new Set()) {
    const accounts = this.list();
    if (!accounts.length) return null;
    const now = Date.now();
    for (let offset = 0; offset < accounts.length; offset += 1) {
      const index = (this.cursor + offset) % accounts.length;
      const account = accounts[index];
      if (exclude.has(account.id)) continue;
      if (account.cooldownUntil > now) continue;
      this.cursor = (index + 1) % accounts.length;
      return account;
    }
    const fallback = accounts
      .filter((account) => !exclude.has(account.id))
      .sort((a, b) => a.cooldownUntil - b.cooldownUntil)[0];
    return fallback ?? null;
  }

  penalize(account, ms) {
    if (!account) return;
    account.cooldownUntil = Date.now() + Math.max(1000, ms);
    account.failures += 1;
  }

  reward(account) {
    if (!account) return;
    account.failures = 0;
    account.cooldownUntil = 0;
  }

  describe() {
    const accounts = this.list();
    return accounts.map((account) => {
      const plan = getPlan({ accessToken: account.token });
      const email = account.email ?? plan.email ?? null;
      return {
        id: account.id,
        label: account.label,
        source: account.source,
        account_id: account.accountId ? `${String(account.accountId).slice(0, 8)}…` : null,
        email: email ? `${String(email).split('@')[0].slice(0, 1)}***@${String(email).split('@')[1] ?? ''}` : null,
        plan: plan.plan ?? null,
        valid: plan.valid,
        expires_at: plan.expiresAt ? new Date(plan.expiresAt).toISOString() : null,
        cooling_down: account.cooldownUntil > Date.now(),
        failures: account.failures,
      };
    });
  }
}

export function createAccountPool({ env = process.env, sessionFile = '' } = {}) {
  return new AccountPool({
    accounts: normalizeStaticAccounts(env.CHATGPT_ACCOUNTS || ''),
    sessionFile,
  });
}

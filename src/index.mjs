import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.mjs';
import { createAccountPool } from './accounts.mjs';
import { FileStore } from './lib/store.mjs';
import { UploadCache } from './openai/completion.mjs';
import { createLogger } from './lib/log.mjs';
import { createApp } from './app.mjs';
import { ProxyPool } from './proxy.mjs';
import { ConversationStore } from './openai/conversations.mjs';
import { SessionStore } from './openai/sessions.mjs';

const log = createLogger(config.logLevel);

function resolveSessionFile() {
  if (config.sessionFile) return config.sessionFile;
  for (const candidate of [path.join(config.dataDir, 'session.json'), 'session.json']) {
    if (fs.existsSync(candidate)) return path.resolve(candidate);
  }
  return '';
}

const sessionFile = resolveSessionFile();
const pool = createAccountPool({ env: process.env, sessionFile });
const proxies = new ProxyPool({
  proxies: config.proxies,
  strategy: config.proxyStrategy,
  stickyAccount: config.proxyStickyAccount,
});

const ctx = {
  config,
  pool,
  proxies,
  log,
  fileStore: new FileStore(config.dataDir),
  uploadCache: new UploadCache(config.uploadCacheSize),
  responseStore: new Map(),
  conversations: new ConversationStore({ ttlMs: config.conversationTtlMs, max: config.conversationMax }),
  sessions: new SessionStore({
    file: path.join(config.dataDir, 'conversations.json'),
    ttlMs: config.sessionTtlMs,
    max: config.conversationMax,
    log,
  }),
};

const app = createApp(ctx);
app.listen({ hostname: config.host, port: config.port });

const port = app.server?.port ?? config.port;
log.info(`chatgpt-web2api listening on http://${config.host}:${port}`);
log.info(`mode: ${pool.size ? `${pool.size} account(s)` : 'guest (text only)'}`);
if (sessionFile) log.info(`session file: ${sessionFile}`);
if (pool.sessionError) log.warn(`session file: ${pool.sessionError}`);
for (const error of config.proxyErrors) log.warn(`proxy: ${error}`);
log.info(
  proxies.size
    ? `outbound: ${proxies.size} proxy(ies), ${config.proxyStrategy}${config.proxyStickyAccount ? ', sticky per account' : ''}`
    : 'outbound: direct',
);
if (!config.apiKeys.length) log.warn('API_KEY is empty: anyone who can reach this server can use it');

let stopping = false;
const shutdown = () => {
  if (stopping) return;
  stopping = true;
  log.info('shutting down');
  void app.stop();
  setTimeout(() => process.exit(0), 50).unref?.();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

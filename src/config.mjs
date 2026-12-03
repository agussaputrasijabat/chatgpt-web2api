const DEFAULT_RESPONSE_STYLE = [
  'Output format rules (strict):',
  '- Reply in plain Markdown text only. The response is consumed by an API client or another AI agent, never by the ChatGPT app UI.',
  '- Do NOT use ChatGPT "intelligent UI", generative UI, canvas, widgets, cards, or app components.',
  '- Do NOT emit JSX/XML layout tags such as <row>, <box>, <card>, <title>, <caption>, <icon>, <chart>, <table>, <escape>, or any <ui-*> / <ui_*> tag.',
  '- Never wrap the answer in a component tree. Use Markdown headings, lists, tables, and fenced code blocks instead.',
].join('\n');

const env = process.env;

function number(name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function bool(name, fallback) {
  const raw = env[name];
  if (raw == null || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

function list(name) {
  const raw = env[name];
  if (!raw) return [];
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

const CURATED_MODELS = new Set([
  'auto',
  'gpt-6',
  'gpt-5',
  'gpt-5-1',
  'gpt-5-1-thinking',
  'gpt-5-mini',
  'gpt-5-thinking',
  'gpt-5-pro',
  'gpt-4o',
  'gpt-4-1',
  'gpt-4-1-mini',
  'o3',
  'o4-mini',
]);

const MODEL_ALIASES = {
  'gpt-5.1': 'gpt-5-1',
  'gpt-5.1-thinking': 'gpt-5-1-thinking',
  'gpt-5.1-mini': 'gpt-5-mini',
  'gpt-5.1-pro': 'gpt-5-pro',
  'gpt-5.2': 'gpt-5-1',
  'gpt-4.1': 'gpt-4-1',
  'gpt-4.1-mini': 'gpt-4-1-mini',
  'gpt-4o-mini': 'gpt-4o',
  'o3-mini': 'o4-mini',
  'chatgpt-4o-latest': 'gpt-4o',
};

function parseModelMap() {
  const raw = env.MODEL_MAP;
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [String(key).toLowerCase(), String(value)]));
  } catch {
    return {};
  }
}

const modelMap = parseModelMap();
const defaultModel = (env.DEFAULT_MODEL || 'auto').toLowerCase();
const passthrough = (env.MODEL_PASSTHROUGH || 'curated').toLowerCase();

export function resolveModel(requested) {
  const name = typeof requested === 'string' && requested.trim() ? requested.trim().toLowerCase() : defaultModel;
  const stripped = name.replace(/^(openai|azure|chatgpt)\//, '');

  if (modelMap[stripped]) return modelMap[stripped];
  if (passthrough === 'off') return defaultModel;
  if (MODEL_ALIASES[stripped]) return MODEL_ALIASES[stripped];
  if (passthrough === 'all') return stripped;
  if (CURATED_MODELS.has(stripped)) return stripped;
  return defaultModel;
}

export const config = {
  host: env.HOST || '0.0.0.0',
  port: number('PORT', 8787),
  apiKeys: list('API_KEYS').length ? list('API_KEYS') : list('API_KEY'),
  corsOrigin: env.CORS_ORIGIN || '*',
  publicBaseUrl: (env.PUBLIC_BASE_URL || '').replace(/\/+$/, ''),
  sessionFile: env.CHATGPT_SESSION_FILE || '',
  defaultModel,
  modelCatalog: [...CURATED_MODELS].sort((a, b) => (a === 'auto' ? -1 : b === 'auto' ? 1 : a.localeCompare(b))),
  toolsEnabled: bool('TOOLS_ENABLED', true),
  disableIntelligentUi: bool('DISABLE_INTELLIGENT_UI', true),
  responseStyle: env.RESPONSE_STYLE_PROMPT || (bool('DISABLE_INTELLIGENT_UI', true) ? DEFAULT_RESPONSE_STYLE : ''),
  maxToolResultChars: number('MAX_TOOL_RESULT_CHARS', 20000),
  requestTimeoutMs: number('REQUEST_TIMEOUT_MS', 300000),
  extraSystemPrompt: env.EXTRA_SYSTEM_PROMPT || '',
  dataDir: env.DATA_DIR || '.data',
  maxBodyBytes: number('MAX_BODY_BYTES', 10 * 1024 * 1024),
  maxUploadBytes: number('MAX_UPLOAD_BYTES', 32 * 1024 * 1024),
  uploadCacheSize: number('UPLOAD_CACHE_SIZE', 200),
  logLevel: (env.LOG_LEVEL || 'info').toLowerCase(),
  baseUrl: (env.CHATGPT_BASE_URL || 'https://android.chat.openai.com').replace(/\/+$/, ''),
};

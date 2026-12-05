import { Elysia } from 'elysia';
import { cors } from '@elysiajs/cors';
import { openapi } from '@elysiajs/openapi';
import { HttpError, errorPayload } from './lib/http.mjs';
import { chatRoutes } from './routes/chat.mjs';
import { responsesRoutes } from './routes/responses.mjs';
import { imagesRoutes } from './routes/images.mjs';
import { filesRoutes } from './routes/files.mjs';
import { modelsRoutes } from './routes/models.mjs';
import { healthRoutes } from './routes/health.mjs';
import { docsRoutes } from './routes/docs.mjs';

function corsOrigin(config) {
  if (config.corsOrigin === '*') return true;
  const configured = String(config.corsOrigin || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return (request) => {
    const origin = request.headers.get('origin');
    if (!origin) return true;
    if (configured.length) return configured.includes(origin);
    return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin);
  };
}

const ENDPOINTS = [
  ['POST', '/v1/chat/completions', 'OpenAI chat completions (stream + tools)'],
  ['POST', '/v1/responses', 'OpenAI Responses API (function + custom tools)'],
  ['POST', '/v1/completions', 'Legacy text completions'],
  ['POST', '/v1/images/generations', 'Generate images'],
  ['POST', '/v1/images/edits', 'Edit images (multipart)'],
  ['POST', '/v1/files', 'Upload a file (multipart)'],
  ['GET', '/v1/files', 'List files'],
  ['GET', '/v1/models', 'List models'],
  ['GET', '/v1/accounts', 'Account and plan status'],
  ['GET', '/health', 'Health check'],
];

function landingPage(ctx) {
  const mode = ctx.pool.size ? `${ctx.pool.size} account${ctx.pool.size > 1 ? 's' : ''}` : 'guest';
  const rows = ENDPOINTS.map(
    ([method, path, description]) =>
      `<tr><td><span class="m ${method.toLowerCase()}">${method}</span></td><td><code>${path}</code></td><td>${description}</td></tr>`,
  ).join('');

  return new Response(
    `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>chatgpt-web2api</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; background: #0b0c0e; color: #e7e9ee; font: 15px/1.6 ui-sans-serif, -apple-system, system-ui, sans-serif; }
  main { max-width: 860px; margin: 0 auto; padding: 56px 24px 80px; }
  h1 { font-size: 28px; letter-spacing: -0.02em; margin: 0 0 6px; }
  .sub { color: #9aa1ad; margin: 0 0 28px; }
  .pill { display: inline-block; padding: 2px 9px; border: 1px solid #2a2e36; border-radius: 999px; font-size: 12px; color: #a7f3d0; background: #0f1a16; }
  table { width: 100%; border-collapse: collapse; margin-top: 10px; }
  td { padding: 10px 8px; border-bottom: 1px solid #1b1e24; vertical-align: top; }
  td:nth-child(3) { color: #9aa1ad; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #dbe2ef; }
  .m { font-family: ui-monospace, Menlo, monospace; font-size: 11px; padding: 2px 6px; border-radius: 5px; }
  .m.post { background: #14251c; color: #86efac; }
  .m.get { background: #14202b; color: #93c5fd; }
  .note { margin-top: 26px; color: #9aa1ad; font-size: 13px; }
  a { color: #93c5fd; }
  pre { background: #101216; border: 1px solid #1b1e24; padding: 14px; border-radius: 10px; overflow: auto; font-size: 13px; }
</style>
</head>
<body>
<main>
  <h1>chatgpt-web2api</h1>
  <p class="sub">OpenAI-compatible gateway to the ChatGPT Android backend · <span class="pill">${mode}</span></p>
  <table>${rows}</table>
  <p class="note">API guide: <a href="/api-docs">/api-docs</a> · OpenAPI UI: <a href="/docs">/docs</a> · OpenAPI JSON: <a href="/openapi/json">/openapi/json</a></p>
  <pre>curl http://localhost:${ctx.config.port}/v1/chat/completions \\
  -H 'content-type: application/json' \\
  -d '{"model":"auto","messages":[{"role":"user","content":"hello"}]}'</pre>
</main>
</body>
</html>`,
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  );
}

export function createApp(ctx) {
  const timings = new WeakMap();

  return new Elysia({ name: 'chatgpt-web2api' })
    .use(
      cors({
        origin: corsOrigin(ctx.config),
        methods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
        allowedHeaders: true,
        exposeHeaders: true,
        credentials: false,
        maxAge: 86400,
      }),
    )
    .use(
      openapi({
        path: '/docs',
        documentation: {
          info: {
            title: 'chatgpt-web2api',
            version: '1.0.0',
            description:
              'OpenAI-compatible API backed by the ChatGPT Android backend. Supports streaming, function/tool calling, web search, images and files.',
          },
        },
      }),
    )
    .onRequest(({ request }) => {
      timings.set(request, performance.now());
    })
    .onAfterHandle(({ request, set }) => {
      const started = timings.get(request);
      if (started == null) return;
      timings.delete(request);
      const path = new URL(request.url).pathname;
      if (path === '/health' || path === '/' || path.startsWith('/docs') || path.startsWith('/api-docs')) return;
      const status = Number(set.status) || 200;
      ctx.log.info(`${request.method} ${path} ${status} ${Math.round(performance.now() - started)}ms`);
    })
    .onError(({ code, error, set }) => {
      if (error instanceof HttpError) {
        set.status = error.status;
        if (error.headers) {
          for (const [key, value] of Object.entries(error.headers)) set.headers[key] = value;
        }
        return errorPayload(error);
      }
      if (code === 'NOT_FOUND') {
        set.status = 404;
        return errorPayload(new HttpError('Route not found', { status: 404, code: 'not_found' }));
      }
      if (code === 'PARSE') {
        set.status = 400;
        return errorPayload(new HttpError('Malformed request body', { status: 400, code: 'invalid_body' }));
      }
      if (code === 'VALIDATION') {
        set.status = 422;
        return errorPayload(new HttpError(error.message, { status: 422, code: 'validation_error' }));
      }
      ctx.log.error('Unhandled error:', error);
      set.status = 500;
      return errorPayload(new HttpError('Internal server error', { status: 500, code: 'internal_error' }));
    })
    .get('/', ({ request, set }) => {
      set.headers['content-type'] = 'text/html; charset=utf-8';
      return landingPage(ctx);
    })
    .get('/v1', () => {
      return {
        object: 'service',
        service: 'chatgpt-web2api',
        version: '1.0.0',
        mode: ctx.pool.size ? 'account' : 'guest',
        endpoints: ENDPOINTS.map(([method, path, description]) => ({ method, path, description })),
      };
    })
    .use(docsRoutes(ctx))
    .use(healthRoutes(ctx))
    .use(modelsRoutes(ctx))
    .use(chatRoutes(ctx))
    .use(responsesRoutes(ctx))
    .use(imagesRoutes(ctx))
    .use(filesRoutes(ctx));
}

export { landingPage };

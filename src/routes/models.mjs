import { Elysia } from 'elysia';
import { HttpError } from '../lib/http.mjs';
import { authenticate } from '../lib/auth.mjs';
import { listModels } from '../upstream/chatgpt.mjs';

const CREATED = 1700000000;
const CACHE_TTL_MS = 5 * 60 * 1000;

function modelObject(id) {
  return { id, object: 'model', created: CREATED, owned_by: 'openai' };
}

export function buildModelIds(ctx, data) {
  const ids = [];
  const seen = new Set();
  const push = (slug) => {
    if (typeof slug !== 'string' || !slug || seen.has(slug)) return;
    seen.add(slug);
    ids.push(slug);
  };

  push('auto');

  const versions = Array.isArray(data?.versions) ? data.versions : [];
  if (versions.length) {
    for (const version of versions) {
      if (version.enabled === false) continue;
      for (const slug of version.slugs ?? []) push(slug);
    }
    if (data.default_model_slug) push(data.default_model_slug);
    for (const model of data.models ?? []) {
      if (model.tags?.includes('hidden')) continue;
      if (String(model.slug).startsWith('chatgpt_alpha')) continue;
      if (!/^gpt-/.test(String(model.slug))) continue;
      if (/-instant$|-thinking$|-mini$|-t-mini$|-wm$/.test(String(model.slug))) continue;
      push(model.slug);
    }
  } else {
    for (const model of data?.models ?? []) {
      if (model.tags?.includes('hidden')) continue;
      if (String(model.slug).startsWith('chatgpt_alpha')) continue;
      push(model.slug);
    }
  }

  if (ids.length <= 1) {
    for (const id of ctx.config.modelCatalog) push(id);
  }

  return ids;
}

export function modelsRoutes(ctx) {
  const cache = { data: null, at: 0 };

  return new Elysia({ name: 'models-routes', prefix: '/v1' })
    .get(
      '/models',
      async ({ request }) => {
        authenticate(ctx, request);

        if (!cache.data || Date.now() - cache.at > CACHE_TTL_MS) {
          const account = ctx.pool.pick();
          if (account) {
            const proxy = ctx.proxies?.pick(account.id) ?? null;
            try {
              const data = await listModels({
                account,
                accessToken: account.token,
                accountId: account.accountId,
                baseUrl: ctx.config.baseUrl,
                proxy,
                signal: AbortSignal.timeout(10000),
              });
              cache.data = data;
              cache.at = Date.now();
              ctx.proxies?.reward(proxy);
            } catch (error) {
              ctx.log.warn('model catalog fetch failed, using fallback:', error.message);
            }
          }
        }

        return {
          object: 'list',
          data: buildModelIds(ctx, cache.data).map(modelObject),
        };
      },
      { detail: { tags: ['Models'], summary: 'List available models' } },
    )
    .get(
      '/models/:id',
      ({ request, params }) => {
        authenticate(ctx, request);
        const known =
          ctx.config.modelCatalog.includes(params.id) ||
          /^(auto|gpt-[0-9a-z.-]+|o[0-9][a-z0-9.-]*|research)$/.test(params.id);
        if (!known) throw new HttpError('Model not found', { status: 404, param: 'id', code: 'model_not_found' });
        return modelObject(params.id);
      },
      { detail: { tags: ['Models'], summary: 'Retrieve a model' } },
    );
}

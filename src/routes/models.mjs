import { Elysia } from 'elysia';
import { HttpError } from '../lib/http.mjs';
import { authenticate } from '../lib/auth.mjs';

const CREATED = 1700000000;

function modelObject(id) {
  return { id, object: 'model', created: CREATED, owned_by: 'openai' };
}

export function modelsRoutes(ctx) {
  return new Elysia({ name: 'models-routes', prefix: '/v1' })
    .get(
      '/models',
      ({ request }) => {
        authenticate(ctx, request);
        return {
          object: 'list',
          data: ctx.config.modelCatalog.map(modelObject),
        };
      },
      { detail: { tags: ['Models'], summary: 'List available models' } },
    )
    .get(
      '/models/:id',
      ({ request, params }) => {
        authenticate(ctx, request);
        const known = ctx.config.modelCatalog.includes(params.id);
        if (!known) throw new HttpError('Model not found', { status: 404, param: 'id', code: 'model_not_found' });
        return modelObject(params.id);
      },
      { detail: { tags: ['Models'], summary: 'Retrieve a model' } },
    );
}

import { Elysia } from 'elysia';
import { authenticate } from '../lib/auth.mjs';

export function healthRoutes(ctx) {
  return new Elysia({ name: 'health-routes' })
    .get(
      '/health',
      () => ({
        status: 'ok',
        service: 'chatgpt-web2api',
        version: '1.0.0',
        mode: ctx.pool.size ? 'account' : 'guest',
        accounts: ctx.pool.size,
        proxies: ctx.proxies?.size ?? 0,
        outbound: ctx.proxies?.size ? 'proxy' : 'direct',
        uptime: Math.round(process.uptime()),
      }),
      { detail: { tags: ['System'], summary: 'Health check' } },
    )
    .get(
      '/v1/accounts',
      ({ request }) => {
        authenticate(ctx, request);
        return {
          object: 'list',
          mode: ctx.pool.size ? 'account' : 'guest',
          data: ctx.pool.describe(),
        };
      },
      { detail: { tags: ['System'], summary: 'List configured ChatGPT accounts' } },
    )
    .get(
      '/v1/proxies',
      ({ request }) => {
        authenticate(ctx, request);
        return {
          object: 'list',
          strategy: ctx.proxies?.size ? ctx.proxies.strategy : 'none',
          sticky_account: ctx.proxies?.stickyAccount ?? false,
          data: ctx.proxies?.describe() ?? [],
        };
      },
      { detail: { tags: ['System'], summary: 'List outbound proxies' } },
    );
}

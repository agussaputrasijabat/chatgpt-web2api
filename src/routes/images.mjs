import { Elysia } from 'elysia';
import { readJson, readFormData, HttpError, publicOrigin } from '../lib/http.mjs';
import { withAccount } from '../openai/completion.mjs';
import { authenticate } from '../lib/auth.mjs';
import { signFileQuery } from '../lib/sign.mjs';
import {
  generateImage as upstreamGenerate,
  editImage as upstreamEdit,
  uploadFile as upstreamUpload,
  downloadFile as upstreamDownload,
} from '../upstream/chatgpt.mjs';

function credentials(account, config, signal, proxy) {
  return {
    account,
    accessToken: account.token,
    accountId: account.accountId,
    baseUrl: config.baseUrl,
    signal,
    proxy,
  };
}

function requireAccount(account) {
  if (!account) {
    throw new HttpError('Image generation requires a logged-in ChatGPT account. Set CHATGPT_TOKEN or CHATGPT_SESSION_FILE.', {
      status: 401,
      code: 'account_required',
    });
  }
}

function sizeHint(size, prompt) {
  if (!size || size === 'auto') return prompt;
  const ratio = {
    '1024x1024': 'square 1:1',
    '1536x1024': 'landscape 3:2',
    '1024x1536': 'portrait 2:3',
    '1792x1024': 'landscape 16:9',
    '1024x1792': 'portrait 9:16',
  }[size];
  if (!ratio) return prompt;
  return `${prompt}\n\nRender the image with a ${ratio} aspect ratio.`;
}

async function materialize(ctx, request, account, images, responseFormat, n, proxy) {
  const origin = publicOrigin(request, ctx.config);
  const data = [];

  for (const image of images.slice(0, n)) {
    const download = await upstreamDownload(image.fileId, credentials(account, ctx.config, undefined, proxy));
    const mimeType = download.mimeType?.startsWith('image/') ? download.mimeType : 'image/png';
    const stored = ctx.fileStore.add({
      buffer: download.buffer,
      filename: download.fileName ?? `${image.fileId}.png`,
      mimeType,
      purpose: 'generated',
      source: 'generated',
    });

    if (responseFormat === 'b64_json') {
      data.push({ b64_json: download.buffer.toString('base64') });
    } else {
      data.push({
        url: `${origin}/v1/files/${stored.public.id}/content?${signFileQuery(stored.public.id)}`,
        revised_prompt: null,
      });
    }
  }

  return data;
}

export function imagesRoutes(ctx) {
  return new Elysia({ name: 'images-routes', prefix: '/v1' })
    .post(
      '/images/generations',
      async ({ request }) => {
        authenticate(ctx, request);
        const body = await readJson(request, ctx.config.maxBodyBytes);
        if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
          throw new HttpError('`prompt` is required', { status: 400, param: 'prompt', code: 'invalid_prompt' });
        }

        const n = Math.min(Math.max(Number(body.n ?? 1) || 1, 1), 4);
        const responseFormat = body.response_format === 'b64_json' ? 'b64_json' : 'url';
        const prompt = sizeHint(body.size, body.prompt);

        const { result } = await withAccount(ctx.pool, async (account, { proxy }) => {
          requireAccount(account);
          const images = [];
          for (let index = 0; index < n; index += 1) {
            const generated = await upstreamGenerate(prompt, credentials(account, ctx.config, request.signal, proxy));
            if (!generated.images?.length) {
              throw new HttpError('ChatGPT returned no image for this prompt', { status: 502, code: 'no_image' });
            }
            images.push(...generated.images);
          }
          return materialize(ctx, request, account, images, responseFormat, n, proxy);
        }, { proxyPool: ctx.proxies });

        return {
          created: Math.floor(Date.now() / 1000),
          data: result,
        };
      },
      { parse: 'none', detail: { tags: ['Images'], summary: 'Generate an image' } },
    )
    .post(
      '/images/edits',
      async ({ request }) => {
        authenticate(ctx, request);
        const form = await readFormData(request, ctx.config.maxUploadBytes);
        const prompt = form.get('prompt');
        if (typeof prompt !== 'string' || !prompt.trim()) {
          throw new HttpError('`prompt` is required', { status: 400, param: 'prompt', code: 'invalid_prompt' });
        }

        const files = form.getAll('image').filter((value) => typeof value === 'object' && value && 'arrayBuffer' in value);
        if (!files.length) {
          throw new HttpError('`image` is required (multipart/form-data)', { status: 400, param: 'image', code: 'invalid_image' });
        }

        const source = files[0];
        const buffer = Buffer.from(await source.arrayBuffer());
        const name = source.name ?? 'image.png';
        const mimeType = source.type || 'image/png';
        const responseFormat = form.get('response_format') === 'b64_json' ? 'b64_json' : 'url';
        const size = typeof form.get('size') === 'string' ? form.get('size') : null;
        const n = Math.min(Math.max(Number(form.get('n') ?? 1) || 1, 1), 4);

        const { result } = await withAccount(ctx.pool, async (account, { proxy }) => {
          requireAccount(account);
          const uploaded = await upstreamUpload(buffer, {
            ...credentials(account, ctx.config, request.signal, proxy),
            name,
            mimeType,
            useCase: 'multimodal',
          });
          const edited = await upstreamEdit(
            {
              fileId: uploaded.fileId,
              name,
              mimeType,
              size: uploaded.size,
              width: uploaded.width,
              height: uploaded.height,
            },
            sizeHint(size, prompt),
            credentials(account, ctx.config, request.signal, proxy),
          );
          if (!edited.images?.length) {
            throw new HttpError('ChatGPT returned no image for this edit', { status: 502, code: 'no_image' });
          }
          return materialize(ctx, request, account, edited.images, responseFormat, n, proxy);
        }, { proxyPool: ctx.proxies });

        return {
          created: Math.floor(Date.now() / 1000),
          data: result,
        };
      },
      { parse: 'none', detail: { tags: ['Images'], summary: 'Edit an image' } },
    );
}

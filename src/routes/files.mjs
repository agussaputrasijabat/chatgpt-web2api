import { Elysia } from 'elysia';
import { readFormData, HttpError } from '../lib/http.mjs';
import { authenticate } from '../lib/auth.mjs';
import { verifyFileQuery } from '../lib/sign.mjs';
import { uploadFile as upstreamUpload } from '../upstream/chatgpt.mjs';
import { shouldPenalizeAccount } from '../openai/completion.mjs';

function safeFilename(name) {
  return String(name ?? 'file').replace(/["\r\n]/g, '_');
}

export function filesRoutes(ctx) {
  return new Elysia({ name: 'files-routes', prefix: '/v1' })
    .post(
      '/files',
      async ({ request }) => {
        authenticate(ctx, request);
        const form = await readFormData(request, ctx.config.maxUploadBytes);
        const file = form.get('file');

        if (!file || typeof file === 'string' || !('arrayBuffer' in file)) {
          throw new HttpError('`file` is required (multipart/form-data)', { status: 400, param: 'file', code: 'invalid_file' });
        }

        const buffer = Buffer.from(await file.arrayBuffer());
        const filename = file.name || 'file';
        const mimeType = file.type || 'application/octet-stream';
        const purpose = String(form.get('purpose') || 'assistants');
        const useCase = purpose === 'vision' || mimeType.startsWith('image/') ? 'multimodal' : 'my_files';

        let upstreamId = null;
        let accountId = null;

        if (ctx.pool.size) {
          const account = ctx.pool.pick();
          if (account) {
            const proxy = ctx.proxies?.pick(account.id) ?? null;
            try {
              const uploaded = await upstreamUpload(buffer, {
                account,
                accessToken: account.token,
                accountId: account.accountId,
                baseUrl: ctx.config.baseUrl,
                name: filename,
                mimeType,
                useCase,
                signal: request.signal,
                proxy,
              });
              upstreamId = uploaded.fileId;
              accountId = account.id;
              ctx.pool.reward(account);
              ctx.proxies?.reward(proxy);
            } catch (error) {
              if (shouldPenalizeAccount(error)) ctx.pool.penalize(account, 15000);
              ctx.proxies?.penalize(proxy, 30000);
              ctx.log.warn('upstream file upload failed; stored locally only:', error.message);
            }
          }
        }

        const { public: item } = ctx.fileStore.add({
          buffer,
          filename,
          mimeType,
          purpose,
          upstreamId,
          accountId,
        });

        return item;
      },
      { parse: 'none', detail: { tags: ['Files'], summary: 'Upload a file' } },
    )
    .get(
      '/files',
      ({ request }) => {
        authenticate(ctx, request);
        const url = new URL(request.url);
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 100) || 100, 1), 1000);
        const all = ctx.fileStore.list();
        const items = all.slice(0, limit).map((item) => ctx.fileStore.toPublic(item));
        return {
          object: 'list',
          data: items,
          first_id: items[0]?.id ?? null,
          last_id: items[items.length - 1]?.id ?? null,
          has_more: all.length > limit,
        };
      },
      { detail: { tags: ['Files'], summary: 'List files' } },
    )
    .get(
      '/files/:id/content',
      ({ request, params }) => {
        let signedUrl = false;
        try {
          authenticate(ctx, request);
        } catch (error) {
          const url = new URL(request.url);
          if (!verifyFileQuery(params.id, url.searchParams.get('exp'), url.searchParams.get('sig'))) throw error;
          signedUrl = true;
        }

        const item = ctx.fileStore.get(params.id);
        const buffer = ctx.fileStore.read(params.id);
        if (!item || !buffer) {
          throw new HttpError('File not found', { status: 404, param: 'id', code: 'file_not_found' });
        }
        return new Response(buffer, {
          headers: {
            'content-type': item.mime_type || 'application/octet-stream',
            'content-length': String(buffer.length),
            'content-disposition': `inline; filename="${safeFilename(item.filename)}"`,
            'cache-control': signedUrl ? 'public, max-age=3600' : 'private, no-store',
          },
        });
      },
      { detail: { tags: ['Files'], summary: 'Download file content' } },
    )
    .get(
      '/files/:id',
      ({ request, params }) => {
        authenticate(ctx, request);
        const item = ctx.fileStore.get(params.id);
        if (!item) throw new HttpError('File not found', { status: 404, param: 'id', code: 'file_not_found' });
        return ctx.fileStore.toPublic(item);
      },
      { detail: { tags: ['Files'], summary: 'Retrieve file metadata' } },
    )
    .delete(
      '/files/:id',
      ({ request, params }) => {
        authenticate(ctx, request);
        const removed = ctx.fileStore.remove(params.id);
        if (!removed) throw new HttpError('File not found', { status: 404, param: 'id', code: 'file_not_found' });
        return { id: params.id, object: 'file', deleted: true };
      },
      { detail: { tags: ['Files'], summary: 'Delete a file' } },
    );
}

import crypto from 'node:crypto';
import { HttpError } from './http.mjs';

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/** Returns the API key the client used, or an empty string when the server asks for none. */
export function authenticate(ctx, request) {
  const keys = ctx.config.apiKeys;
  if (!keys?.length) return '';

  const header = request.headers.get('authorization') ?? '';
  const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  const apiKey = (request.headers.get('x-api-key') ?? '').trim();
  const provided = bearer || apiKey;

  if (!provided || !keys.some((key) => safeEqual(key, provided))) {
    throw new HttpError('Invalid or missing API key', { status: 401, code: 'invalid_api_key' });
  }
  return provided;
}

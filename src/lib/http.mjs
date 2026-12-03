export class HttpError extends Error {
  constructor(message, { status = 400, code = null, param = null, type = null, headers = null } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code ?? defaultCode(status);
    this.param = param;
    this.type = type ?? defaultType(status);
    this.headers = headers;
  }
}

function defaultType(status) {
  if (status === 401 || status === 403) return 'authentication_error';
  if (status === 404) return 'invalid_request_error';
  if (status === 413) return 'invalid_request_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'invalid_request_error';
}

function defaultCode(status) {
  if (status === 401) return 'invalid_api_key';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 413) return 'payload_too_large';
  if (status === 429) return 'rate_limit_exceeded';
  if (status >= 500) return 'internal_error';
  return 'invalid_request';
}

export function errorPayload(error) {
  return {
    error: {
      message: error.message || 'Unknown error',
      type: error.type ?? defaultType(error.status ?? 500),
      param: error.param ?? null,
      code: error.code ?? defaultCode(error.status ?? 500),
    },
  };
}

export function publicOrigin(request, config) {
  if (config?.publicBaseUrl) return config.publicBaseUrl;
  const url = new URL(request.url);
  if (!config?.trustProxy) return `${url.protocol}//${url.host}`;
  const forwardedProto = request.headers.get('x-forwarded-proto');
  const forwardedHost = request.headers.get('x-forwarded-host');
  const proto = forwardedProto?.split(',')[0]?.trim() || url.protocol.replace(':', '');
  const host = forwardedHost?.split(',')[0]?.trim() || request.headers.get('host') || url.host;
  return `${proto}://${host}`;
}

export async function readRawBody(request, limit = 10 * 1024 * 1024) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared && declared > limit) {
    throw new HttpError(`Request body too large (${declared} bytes, limit ${limit})`, { status: 413 });
  }
  if (!request.body) return Buffer.alloc(0);

  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw new HttpError(`Request body too large (limit ${limit} bytes)`, { status: 413 });
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  return Buffer.concat(chunks);
}

export async function readJson(request, limit = 10 * 1024 * 1024) {
  const buffer = await readRawBody(request, limit);
  const text = buffer.toString('utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError('Invalid JSON body', { status: 400, code: 'invalid_json' });
  }
}

export async function readFormData(request, limit = 32 * 1024 * 1024) {
  let buffer;
  try {
    buffer = await readRawBody(request, limit);
  } catch (error) {
    if (error instanceof HttpError && error.status === 413) {
      throw new HttpError(error.message.replace('Request body', 'Upload'), { status: 413 });
    }
    throw error;
  }
  const headers = new Headers(request.headers);
  headers.delete('content-length');
  const inner = new Request('http://localhost/upload', {
    method: 'POST',
    headers,
    body: buffer,
  });
  try {
    return await inner.formData();
  } catch {
    throw new HttpError('Expected multipart/form-data body', { status: 400, code: 'invalid_multipart' });
  }
}

export function createSSE(onCancel) {
  const encoder = new TextEncoder();
  let controller = null;
  let closed = false;

  const stream = new ReadableStream({
    start(c) {
      controller = c;
    },
    cancel() {
      closed = true;
      onCancel?.();
    },
  });

  const write = (chunk) => {
    if (closed || !controller) return false;
    try {
      controller.enqueue(encoder.encode(chunk));
      return true;
    } catch {
      closed = true;
      return false;
    }
  };

  return {
    stream,
    get closed() {
      return closed;
    },
    data(payload) {
      return write(typeof payload === 'string' ? payload : `data: ${JSON.stringify(payload)}\n\n`);
    },
    event(name, payload) {
      return write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
    },
    done() {
      write('data: [DONE]\n\n');
    },
    close() {
      if (closed) return;
      closed = true;
      try {
        controller?.close();
      } catch {
        /* already closed */
      }
    },
  };
}

export function sseResponse(sse) {
  return new Response(sse.stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    },
  });
}

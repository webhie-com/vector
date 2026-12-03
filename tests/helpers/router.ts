import { AuthManager } from '../../src/auth/protected';
import { CacheManager } from '../../src/cache/manager';
import { VectorRouter } from '../../src/core/router';
import { MiddlewareManager } from '../../src/middleware/manager';

/**
 * Build a fresh `VectorRouter` with its own `MiddlewareManager`, `AuthManager`
 * and `CacheManager`, returning every collaborator for per-test stubbing.
 */
export function makeRouter() {
  const middleware = new MiddlewareManager();
  const auth = new AuthManager();
  const cache = new CacheManager();
  return {
    router: new VectorRouter(middleware, auth, cache),
    auth,
    cache,
    middleware,
  };
}

/** POST-style JSON `Request`; `GET` never carries a body. */
export function jsonRequest(url: string, method = 'POST', body?: object) {
  return new Request(url, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method !== 'GET' && { body: body ? JSON.stringify(body) : undefined }),
  });
}

/** `ReadableStream` enqueueing every chunk then closing — a chunked text body. */
export function chunkedBody(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

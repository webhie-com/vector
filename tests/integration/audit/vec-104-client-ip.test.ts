// Regression tests for VEC-104 (audit GAP-4), driven through a real server started by Vector.
// Before the fix, middleware in vector.config.ts had no way to read the client's IP address: the
// Bun server (and its `requestIP()`) is not reachable from config under `vector start`.
// Documented contract (docs/routing.md, "Request Fields"): `ctx.clientIp` is the address of the
// connection the request arrived on (Bun's `server.requestIP()`), read on first access, in route
// handlers, `before`/`after` middleware and the auth handler alike, on both routers and on `404`s.
// Forwarding headers such as `X-Forwarded-For` are never read; an assignment overrides the value.
import { describe, expect, test } from 'bun:test';
import { createResponse, route, startVector } from '../../../src/index';
import { routerMatrix, servedBy, startApp } from '../../harness';

// The harness binds 127.0.0.1, and `fetch` connects from it.
const CLIENT_IP = '127.0.0.1';

describe('VEC-104: ctx.clientIp is the address the request came from', () => {
  // @behaviour CTX-019
  test('original repro: before and after middleware from the config can read the client IP', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/hello', expose: true }, () => ({ ok: true }))],
      config: {
        before: [
          (ctx) => {
            ctx.state.ipBefore = ctx.clientIp;
          },
        ],
        after: [
          (response, ctx) => {
            response.headers.set('x-ip-before', String(ctx.state.ipBefore));
            response.headers.set('x-ip-after', String(ctx.clientIp));
            return response;
          },
        ],
      },
    });

    const res = await app.fetch('/hello');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-ip-before')).toBe(CLIENT_IP);
    expect(res.headers.get('x-ip-after')).toBe(CLIENT_IP);
  });

  // @behaviour CTX-019
  test.each(routerMatrix('/items'))('$name: a route handler reads ctx.clientIp', async (variant) => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: variant.route, expose: true }, (ctx) =>
          createResponse(200, null, {
            headers: { 'x-ip': String(ctx.clientIp), 'x-router': servedBy(ctx.request) },
          })
        ),
      ],
    });

    const res = await app.fetch(variant.path('42'), { method: variant.method });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-router')).toBe(variant.router);
    expect(res.headers.get('x-ip')).toBe(CLIENT_IP);
  });

  // @behaviour CTX-019
  test('the auth handler, a 404 and a 405 see it too', async () => {
    const seenByAuth: unknown[] = [];
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/me', expose: true, auth: true }, (ctx) => ({ ip: ctx.clientIp }))],
      config: {
        auth: (ctx) => {
          seenByAuth.push(ctx.clientIp);
          return { id: 'alice' };
        },
        after: [
          (response, ctx) => {
            response.headers.set('x-ip', String(ctx.clientIp));
            return response;
          },
        ],
      },
    });

    const me = await app.fetch('/me');
    expect(await me.json()).toEqual({ ip: CLIENT_IP });
    expect(seenByAuth).toEqual([CLIENT_IP]);

    const missing = await app.fetch('/nope');
    expect(missing.status).toBe(404);
    expect(missing.headers.get('x-ip')).toBe(CLIENT_IP);

    const wrongMethod = await app.fetch('/me', { method: 'DELETE' });
    expect(wrongMethod.status).toBe(405);
    expect(wrongMethod.headers.get('x-ip')).toBe(CLIENT_IP);
  });

  // @behaviour CTX-019
  test('forwarding headers do not change it', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/ip', expose: true }, (ctx) => ({ ip: ctx.clientIp }))],
    });

    const res = await app.fetch('/ip', {
      headers: { 'x-forwarded-for': '203.0.113.7', forwarded: 'for=203.0.113.7', 'x-real-ip': '203.0.113.7' },
    });
    expect(await res.json()).toEqual({ ip: CLIENT_IP });
  });

  // @behaviour CTX-019
  test('middleware can assign it, e.g. from a header a trusted proxy sets', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/ip', expose: true }, (ctx) => ({ ip: ctx.clientIp }))],
      config: {
        before: [
          (ctx) => {
            ctx.clientIp = ctx.request.headers.get('x-real-ip') ?? ctx.clientIp;
          },
        ],
      },
    });

    expect(await (await app.fetch('/ip', { headers: { 'x-real-ip': '203.0.113.7' } })).json()).toEqual({
      ip: '203.0.113.7',
    });
    expect(await (await app.fetch('/ip')).json()).toEqual({ ip: CLIENT_IP });
  });

  // @behaviour CTX-019
  test('a bodyLimit route that has read its body still gets it', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/upload', expose: true, rawRequest: true, bodyLimit: 1024 }, async (ctx) => ({
          size: (await ctx.request.text()).length,
          ip: ctx.clientIp,
        })),
      ],
    });

    const res = await app.fetch('/upload', { method: 'POST', body: 'x'.repeat(100) });
    expect(await res.json()).toEqual({ size: 100, ip: CLIENT_IP });
  });

  // @behaviour CTX-019
  test('a request still running on a stopped server keeps it while newer servers start and stop', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const slow = route({ method: 'GET', path: '/slow', expose: true }, async (ctx) => {
      started.resolve();
      await release.promise;
      return { ip: ctx.clientIp };
    });
    const config = { port: 0, hostname: '127.0.0.1' };
    const first = await startVector({ routes: [slow], config });
    let second: typeof first | undefined;
    try {
      const pending = fetch(`http://127.0.0.1:${first.server.port}/slow`);
      await started.promise;
      first.stop(); // does not wait for the request to finish
      second = await startVector({ routes: [slow], config });
      await second.shutdown();

      release.resolve();
      expect(await (await pending).json()).toEqual({ ip: CLIENT_IP });
    } finally {
      release.resolve();
      first.server.stop(true);
      await second?.server.stop(true);
      await first.shutdown();
    }
  });
});

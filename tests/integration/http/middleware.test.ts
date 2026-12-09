// `before` / `after` middleware through a real server (docs/configuration.md "Hook Execution
// Semantics", CHANGELOG.md). `after` runs on every response the router produces, CORS headers are
// applied after it, and both hold on Bun's native router and Vector's JS router alike.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  type AfterMiddlewareHandler,
  type BeforeMiddlewareHandler,
  createResponse,
  type ProtectedHandler,
  route,
  type VectorContext,
} from '../../../src/index';
import { authenticate, routerMatrix, servedBy, startApp, type TestApp, users } from '../../harness';

const ORIGIN = 'https://app.example';

/** Fails validation when `?n=` is present and not all digits. */
const digitsQuery = z.object({ query: z.object({ n: z.string().regex(/^\d+$/).optional() }) });

/** What an `after` middleware saw for one response. */
interface AfterCall {
  status: number;
  authUser: unknown;
  metadata: unknown;
  params: unknown;
  query: unknown;
  cookies: unknown;
}

/** Copy a response with `change` applied to a fresh, mutable set of headers. */
function withHeaders(response: Response, change: (headers: Headers) => void): Response {
  const headers = new Headers(response.headers);
  change(headers);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

describe('after middleware and CORS on every kind of response, across the router matrix', () => {
  const matrices = { ok: routerMatrix('/ok'), guarded: routerMatrix('/guarded'), hidden: routerMatrix('/hidden') };

  matrices.ok.forEach((variant, i) => {
    const ok = variant;
    const guarded = matrices.guarded[i]!;
    const hidden = matrices.hidden[i]!;

    describe(variant.name, () => {
      let app: TestApp;
      const calls: AfterCall[] = [];
      const events: string[] = [];

      const record: AfterMiddlewareHandler = (response, ctx) => {
        events.push('after');
        calls.push({
          status: response.status,
          authUser: ctx.authUser,
          metadata: ctx.metadata,
          params: ctx.params,
          query: ctx.query,
          cookies: ctx.cookies,
        });
        // Mark the response, and try to strip CORS: CORS is applied after `after`, so it must survive.
        return withHeaders(response, (headers) => {
          headers.set('x-after', 'ran');
          const corsNames = Array.from(headers.keys()).filter((name) => name.startsWith('access-control-'));
          for (const name of corsNames) headers.delete(name);
        });
      };
      const block: BeforeMiddlewareHandler = (ctx) => {
        events.push('before');
        if (ctx.request.headers.has('x-explode')) throw new Error('before failed');
        return ctx.request.headers.has('x-block') ? new Response('blocked', { status: 451 }) : undefined;
      };
      const auth: ProtectedHandler = (ctx) => {
        events.push('auth');
        return authenticate(ctx);
      };

      beforeAll(async () => {
        app = await startApp({
          routes: [
            route(
              {
                method: 'GET',
                path: ok.route,
                expose: true,
                metadata: { route: 'ok' },
                schema: { input: digitsQuery },
              },
              (ctx) => {
                events.push('handler');
                if (ctx.query.throw === 'error') throw new Error('handler failed');
                if (ctx.query.throw === 'response') throw new Response('teapot', { status: 418 });
                return createResponse(200, { ok: true }, { headers: { 'x-router': servedBy(ctx.request) } });
              }
            ),
            route({ method: 'GET', path: guarded.route, expose: true, auth: true }, () => {
              events.push('handler');
              return { guarded: true };
            }),
            route({ method: 'GET', path: hidden.route, expose: false }, () => ({ hidden: true })),
          ],
          config: { before: [block], after: [record], auth, cors: { origin: [ORIGIN], credentials: true } },
        });
      });
      afterAll(() => app.stop());

      const send = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) => {
        calls.length = 0;
        events.length = 0;
        return app.fetch(path, { method: init.method ?? variant.method, headers: { origin: ORIGIN, ...init.headers } });
      };

      const kinds = [
        { name: 'handler result', status: 200, request: () => send(ok.path('1')), ids: 'MW-006' },
        { name: '422 validation failure', status: 422, request: () => send(`${ok.path('1')}?n=abc`), ids: 'MW-007' },
        { name: 'thrown error', status: 500, request: () => send(`${ok.path('1')}?throw=error`), ids: 'MW-008' },
        { name: 'thrown Response', status: 418, request: () => send(`${ok.path('1')}?throw=response`), ids: 'MW-008' },
        {
          name: 'error thrown in before',
          status: 500,
          request: () => send(ok.path('1'), { headers: { 'x-explode': '1' } }),
          ids: 'MW-008',
        },
        {
          name: 'before short-circuit',
          status: 451,
          request: () => send(guarded.path('1'), { headers: { 'x-block': '1', ...users.alice.headers } }),
          ids: 'MW-009',
        },
        { name: '401 auth failure', status: 401, request: () => send(guarded.path('1')), ids: 'MW-010' },
        { name: '403 expose: false', status: 403, request: () => send(hidden.path('1')), ids: 'MW-011' },
        {
          name: '405 method mismatch',
          status: 405,
          request: () => send(ok.path('1'), { method: 'POST' }),
          ids: 'METHOD-007',
        },
      ];

      for (const kind of kinds) {
        // @behaviour MW-006 MW-007 MW-008 MW-009 MW-010 MW-011 METHOD-007 CORS-016
        test(`${kind.name} (${kind.ids}): after runs once, and CORS headers are applied after it`, async () => {
          const res = await kind.request();

          expect(res.status).toBe(kind.status);
          expect(calls.map((call) => call.status)).toEqual([kind.status]);
          expect(res.headers.get('x-after')).toBe('ran');
          expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
          expect(res.headers.get('access-control-allow-credentials')).toBe('true');
        });
      }

      // @behaviour MW-009 MW-010 MW-011
      test('short-circuits, 401 and 403 reach after with context.authUser unset', async () => {
        for (const kind of kinds.filter((k) => [451, 401, 403].includes(k.status))) {
          await kind.request();
          expect(calls).toHaveLength(1);
          expect(calls[0]!.authUser).toBeUndefined();
        }
        // Control: a successful auth request does reach after with the user.
        await send(guarded.path('1'), { headers: users.alice.headers });
        expect(calls[0]!.authUser).toEqual({ id: 'alice' });
      });

      // @behaviour MW-006
      test('after sees the matched route context on a handler result', async () => {
        const res = await send(`${ok.path('1')}?n=7`, { headers: { cookie: 'c=1' } });

        expect(res.headers.get('x-router')).toBe(variant.router);

        expect(calls).toHaveLength(1);
        expect(calls[0]!.metadata).toEqual({ route: 'ok' });
        expect(calls[0]!.query).toEqual({ n: '7' });
        expect(calls[0]!.cookies).toEqual({ c: '1' });
      });

      // @behaviour MW-001
      test('per-request order is before, auth, handler, after', async () => {
        const res = await send(guarded.path('1'), { headers: users.alice.headers });

        expect(res.status).toBe(200);
        expect(events).toEqual(['before', 'auth', 'handler', 'after']);
      });

      // @behaviour MW-013 CORS-009
      test('a CORS preflight is answered without running after (or before, or the route)', async () => {
        const res = await send(ok.path('1'), {
          method: 'OPTIONS',
          headers: { 'access-control-request-method': 'GET' },
        });

        expect(res.status).toBe(204);
        expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
        expect(res.headers.get('x-after')).toBeNull();
        expect(events).toEqual([]);
      });
    });
  });

  // @behaviour MW-012 CORS-016
  test('404 for an unmatched path reaches after without route metadata, params, query or cookies', async () => {
    const calls: AfterCall[] = [];
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/ok/:id', expose: true, metadata: { route: 'ok' } }, () => ({ ok: true })),
      ],
      config: {
        cors: { origin: [ORIGIN] },
        after: [
          (response: Response, ctx: VectorContext) => {
            calls.push({
              status: response.status,
              authUser: ctx.authUser,
              metadata: ctx.metadata,
              params: ctx.params,
              query: ctx.query,
              cookies: ctx.cookies,
            });
            return withHeaders(response, (headers) => headers.set('x-after', 'ran'));
          },
        ],
      },
    });

    const res = await app.fetch('/nothing/here?q=1', { headers: { origin: ORIGIN, cookie: 'c=1' } });

    expect(res.status).toBe(404);
    expect(res.headers.get('x-after')).toBe('ran');
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.authUser).toBeUndefined();
    expect((call.metadata as { route?: string } | undefined)?.route).toBeUndefined();
    expect(Object.keys((call.params as object | undefined) ?? {})).toEqual([]);
    expect((call.query as { q?: string } | undefined)?.q).toBeUndefined();
    expect((call.cookies as { c?: string } | undefined)?.c).toBeUndefined();
  });
});

describe('before middleware', () => {
  // @behaviour MW-002
  test('several before middlewares run in array order, sharing context.state with the handler', async () => {
    const order: string[] = [];
    const step =
      (name: string): BeforeMiddlewareHandler =>
      (ctx) => {
        order.push(name);
        ctx.state.trail = `${(ctx.state.trail as string | undefined) ?? ''}${name}`;
      };
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/trail', expose: true }, (ctx) => ({ trail: ctx.state.trail }))],
      config: { before: [step('a'), step('b'), step('c')] },
    });

    expect(await (await app.fetch('/trail')).json()).toEqual({ trail: 'abc' });
    expect(order).toEqual(['a', 'b', 'c']);
  });

  // @behaviour MW-003
  test('a before returning a Response short-circuits later befores, auth and the handler', async () => {
    const ran: string[] = [];
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/stop', expose: true, auth: true }, () => {
          ran.push('handler');
          return { reached: true };
        }),
      ],
      config: {
        auth: (ctx) => {
          ran.push('auth');
          return authenticate(ctx);
        },
        before: [
          () => {
            ran.push('first');
          },
          (ctx) => (ctx.request.headers.has('x-stop') ? new Response('stopped here', { status: 409 }) : undefined),
          () => {
            ran.push('third');
          },
        ],
      },
    });

    const res = await app.fetch('/stop', { headers: { 'x-stop': '1', ...users.alice.headers } });

    expect(res.status).toBe(409);
    expect(await res.text()).toBe('stopped here');
    expect(ran).toEqual(['first']);
    // Control: without the short-circuit the whole chain runs.
    ran.length = 0;
    expect((await app.fetch('/stop', { headers: users.alice.headers })).status).toBe(200);
    expect(ran).toEqual(['first', 'third', 'auth', 'handler']);
  });
});

describe('after middleware', () => {
  // @behaviour MW-004 CTX-018
  test('after receives (response, context) and the Response it returns is what the client gets', async () => {
    const seen: { status: number; header: string | null; path: string; state: unknown }[] = [];
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/made', expose: true }, () =>
          createResponse(201, { made: true }, { headers: { 'x-from': 'handler' } })
        ),
      ],
      config: {
        before: [
          (ctx) => {
            ctx.state.mark = 'set in before';
          },
        ],
        after: [
          (response, ctx) => {
            seen.push({
              status: response.status,
              header: response.headers.get('x-from'),
              path: new URL(ctx.request.url).pathname,
              state: ctx.state.mark,
            });
            return new Response('replaced by after', { status: 202, headers: { 'x-from': 'after' } });
          },
        ],
      },
    });

    const res = await app.fetch('/made');

    expect(res.status).toBe(202);
    expect(res.headers.get('x-from')).toBe('after');
    expect(await res.text()).toBe('replaced by after');
    expect(seen).toEqual([{ status: 201, header: 'handler', path: '/made', state: 'set in before' }]);
  });

  // @behaviour MW-005
  test("several after middlewares run in array order, each given the previous one's Response", async () => {
    const append =
      (name: string): AfterMiddlewareHandler =>
      (response) =>
        withHeaders(response, (headers) => headers.set('x-chain', `${headers.get('x-chain') ?? 'handler'}>${name}`));
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/chain', expose: true }, () => ({ ok: true }))],
      config: { after: [append('one'), append('two'), append('three')] },
    });

    const res = await app.fetch('/chain');

    expect(res.headers.get('x-chain')).toBe('handler>one>two>three');
    expect(await res.json()).toEqual({ ok: true });
  });

  // @behaviour MW-014
  test('an after returning a non-Response keeps the current response and warns once per middleware', async () => {
    const returnsUndefined = (() => undefined) as unknown as AfterMiddlewareHandler;
    const returnsString = (() => 'not a response') as unknown as AfterMiddlewareHandler;
    const marks: AfterMiddlewareHandler = (response) =>
      withHeaders(response, (headers) => headers.set('x-last', 'ran'));
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/kept', expose: true }, () =>
          createResponse(203, { kept: true }, { headers: { 'x-handler': 'ran' } })
        ),
      ],
      config: { after: [returnsUndefined, returnsString, marks] },
    });

    for (let i = 0; i < 3; i += 1) {
      const res = await app.fetch('/kept');
      expect(res.status).toBe(203);
      expect(res.headers.get('x-handler')).toBe('ran');
      expect(res.headers.get('x-last')).toBe('ran'); // the next middleware got the kept response
      expect(await res.json()).toEqual({ kept: true });
    }
    const warnings = app.logs.filter((entry) => entry.level === 'warn').map((entry) => entry.text);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('must return a Response; received undefined');
    expect(warnings[1]).toContain('must return a Response; received string');
  });
});

describe('pipeline order around the handler', () => {
  // @behaviour MW-015 EXPOSE-001
  test('an expose: false route answers 403 before any before middleware runs', async () => {
    const ran: string[] = [];
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/internal', expose: false }, () => ({ hidden: true }))],
      config: {
        before: [
          () => {
            ran.push('before');
          },
        ],
      },
    });

    expect((await app.fetch('/internal')).status).toBe(403);
    expect(ran).toEqual([]);
  });

  // @behaviour MW-015
  test('before runs, then auth, then body validation: an unauthenticated invalid body gets 401, not 422', async () => {
    const ran: string[] = [];
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/orders',
            expose: true,
            auth: true,
            schema: { input: z.object({ body: z.object({ qty: z.number() }) }) },
          },
          () => {
            ran.push('handler');
            return { created: true };
          }
        ),
      ],
      config: {
        before: [
          () => {
            ran.push('before');
          },
        ],
        auth: (ctx) => {
          ran.push('auth');
          return authenticate(ctx);
        },
      },
    });
    const post = (body: string, headers: Record<string, string> = {}) =>
      app.fetch('/orders', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body });

    expect((await post('{"qty":"many"}')).status).toBe(401);
    expect(ran).toEqual(['before', 'auth']);

    ran.length = 0;
    expect((await post('{"qty":"many"}', users.alice.headers)).status).toBe(422);
    expect((await post('{not json', users.alice.headers)).status).toBe(400);
    expect(ran).toEqual(['before', 'auth', 'before', 'auth']);

    ran.length = 0;
    expect((await post('{"qty":2}', users.alice.headers)).status).toBe(200);
    expect(ran).toEqual(['before', 'auth', 'handler']);
  });

  // @behaviour MW-015 CACHE-029
  test('before, auth and validation all run before the cache lookup', async () => {
    const ran: string[] = [];
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/report',
            expose: true,
            auth: true,
            cache: { ttl: 60, key: 'report' },
            schema: { input: digitsQuery },
          },
          () => {
            ran.push('handler');
            return { report: 1 };
          }
        ),
      ],
      config: {
        before: [
          () => {
            ran.push('before');
          },
        ],
        auth: (ctx) => {
          ran.push('auth');
          return authenticate(ctx);
        },
      },
    });

    expect((await app.fetch('/report', { headers: users.alice.headers })).status).toBe(200);
    expect((await app.fetch('/report', { headers: users.alice.headers })).status).toBe(200);
    expect(ran).toEqual(['before', 'auth', 'handler', 'before', 'auth']); // the second was a cache hit

    ran.length = 0;
    expect((await app.fetch('/report?n=abc', { headers: users.alice.headers })).status).toBe(422);
    expect((await app.fetch('/report')).status).toBe(401);
    expect(ran).toEqual(['before', 'auth', 'before', 'auth']);
  });
});

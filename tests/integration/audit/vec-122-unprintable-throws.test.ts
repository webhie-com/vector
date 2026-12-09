// Regression tests for VEC-122, driven through a real server started by Vector. A thrown value that
// String() cannot convert (a null-prototype object, an object whose toString/valueOf are missing or
// throw, an Error whose `message` getter throws, or a Proxy that throws on `instanceof`) broke the
// documented outcomes (docs/routing.md, "Error Handling" and "Authentication"):
// - an auth handler throwing one got a 401 whose development message was the error raised while
//   formatting it, not the "Authentication failed" message;
// - a route handler, `before` middleware or cached route throwing one got a plain-text 500 from the
//   server's safety net instead of the standard error body, and `finally` middleware did not run
//   (in development, and for the Proxies outside it too).
import { describe, expect, test } from 'bun:test';
import { route } from '../../../src/index';
import { type RouterVariant, routerMatrix, startApp } from '../../harness';
import { UNPRINTABLE } from '../../helpers/unprintable';

const MODES = ['sync', 'async'] as const;

/** Throws `value` synchronously, or returns a promise rejecting with it. */
const raise = (value: unknown, mode: (typeof MODES)[number]) => {
  if (mode === 'async') return Promise.reject(value);
  throw value;
};

/** The standard error body, without the per-request `timestamp`. */
async function errorBody(res: Response) {
  const { timestamp, ...body } = (await res.json()) as Record<string, unknown>;
  expect(Number.isNaN(Date.parse(String(timestamp)))).toBe(false);
  return body;
}

/** Where the value is thrown; each path is a route base, so one app serves them all. */
const PATHS = ['/auth', '/route', '/before', '/cached', '/finally'] as const;
type ThrowPath = (typeof PATHS)[number];

/** `<path>/:id` for every path: routes Bun's native router serves. */
const PARAM_ROUTES = Object.fromEntries(PATHS.map((path) => [path, `${path}/:id`])) as Record<ThrowPath, string>;

/**
 * One app with a route per path under `variant`'s route shape. Every request throws `probe.value`
 * (as `probe.mode`) at the point its path names; a last `finally` middleware records each status.
 */
async function throwingApp(routes: Record<ThrowPath, string>, development: boolean) {
  const probe = { value: undefined as unknown, mode: 'sync' as (typeof MODES)[number], finallySaw: [] as number[] };
  const throwsAt = (request: Request, path: ThrowPath) => new URL(request.url).pathname.startsWith(`${path}/`);
  const app = await startApp({
    routes: [
      route({ method: 'GET', path: routes['/auth'], expose: true, auth: true }, () => ({ ok: true })),
      route({ method: 'GET', path: routes['/route'], expose: true }, () => raise(probe.value, probe.mode)),
      route({ method: 'GET', path: routes['/before'], expose: true }, () => ({ ok: true })),
      route({ method: 'GET', path: routes['/cached'], expose: true, cache: 60 }, () => raise(probe.value, probe.mode)),
      route({ method: 'GET', path: routes['/finally'], expose: true }, () => ({ ok: true })),
    ],
    config: {
      development,
      auth: () => raise(probe.value, probe.mode) as never,
      before: [
        (ctx) => {
          if (throwsAt(ctx.request, '/before')) return raise(probe.value, probe.mode) as never;
        },
      ],
      finally: [
        (response, ctx) => (throwsAt(ctx.request, '/finally') ? (raise(probe.value, probe.mode) as never) : response),
        (response) => {
          probe.finallySaw.push(response.status);
          return response;
        },
      ],
    },
  });
  return Object.assign(app, { probe });
}

/** The documented answer for each path: status, and the message outside development. */
const EXPECTED: Record<ThrowPath, { status: number; message?: string }> = {
  '/auth': { status: 401, message: 'Unauthorized' },
  '/route': { status: 500, message: 'Internal Server Error' },
  '/before': { status: 500, message: 'Internal Server Error' },
  '/cached': { status: 500, message: 'Internal Server Error' },
  // A throwing `finally` middleware is logged and the response it was given goes on.
  '/finally': { status: 200 },
};

describe('VEC-122: original repros', () => {
  // @behaviour AUTH-002 AUTH-003
  test.each(
    UNPRINTABLE.flatMap((c) => MODES.map((mode) => ({ ...c, mode })))
  )('auth handler, $mode $label: 401 with the authentication-failure message in development', async ({
    value,
    mode,
  }) => {
    await using app = await throwingApp(PARAM_ROUTES, true);
    app.probe.value = value;
    app.probe.mode = mode;

    const res = await app.fetch('/auth/1');

    expect(res.status).toBe(401);
    const body = await errorBody(res);
    expect(body).toEqual({ error: true, message: expect.any(String), statusCode: 401 });
    expect(body.message).toStartWith('Authentication failed');
    expect(app.probe.finallySaw).toEqual([401]);
  });

  // @behaviour ERR-001 ERR-009 MW-008
  test.each(UNPRINTABLE)('route handler, $label: 500 with the standard error body in development', async ({
    value,
  }) => {
    await using app = await throwingApp(PARAM_ROUTES, true);
    app.probe.value = value;

    const res = await app.fetch('/route/1');

    expect(res.status).toBe(500);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = await errorBody(res);
    expect(body).toEqual({ error: true, message: expect.any(String), statusCode: 500 });
    expect(body.message).not.toBe('');
    expect(app.probe.finallySaw).toEqual([500]);
  });
});

describe('VEC-122: every path answers its documented response, and `finally` runs', () => {
  /** The variant called `name` under each path. */
  const perPath = (name: string, pick: (variant: RouterVariant) => string) =>
    Object.fromEntries(
      PATHS.map((path) => {
        const variant = routerMatrix(path).find((v) => v.name === name);
        if (!variant) throw new Error(`routerMatrix has no variant "${name}"`);
        return [path, pick(variant)];
      })
    ) as Record<ThrowPath, string>;
  const variants = routerMatrix(PATHS[0]).map(({ name, method }) => ({
    name,
    method,
    routes: perPath(name, (v) => v.route),
    paths: perPath(name, (v) => v.path('1')),
  }));

  // @behaviour AUTH-002 AUTH-003 ERR-001 ERR-003 ERR-009 MW-008 MW-010
  test.each(variants)('$name: in and outside development', async (variant) => {
    for (const development of [true, false]) {
      await using app = await throwingApp(variant.routes, development);
      for (const { label, value } of UNPRINTABLE) {
        for (const mode of MODES) {
          for (const path of PATHS) {
            app.probe.value = value;
            app.probe.mode = mode;
            app.probe.finallySaw = [];
            const expected = EXPECTED[path];
            const where = { label, mode, path, development };

            const res = await app.fetch(variant.paths[path], { method: variant.method });

            expect({ ...where, status: res.status }).toEqual({ ...where, status: expected.status });
            expect({ ...where, contentType: res.headers.get('content-type') }).toEqual({
              ...where,
              contentType: 'application/json',
            });
            expect({ ...where, finallySaw: app.probe.finallySaw }).toEqual({ ...where, finallySaw: [expected.status] });
            if (variant.method === 'HEAD') {
              expect(await res.text()).toBe('');
            } else if (path === '/finally') {
              expect(await res.json()).toEqual({ ok: true });
            } else {
              const body = await errorBody(res);
              expect({ ...where, body }).toEqual({
                ...where,
                body: { error: true, message: expect.any(String), statusCode: expected.status },
              });
              if (!development) {
                expect({ ...where, message: body.message }).toEqual({ ...where, message: expected.message });
              } else if (path === '/auth') {
                expect(body.message).toStartWith('Authentication failed');
              }
            }
          }
        }
      }
    }
  });
});

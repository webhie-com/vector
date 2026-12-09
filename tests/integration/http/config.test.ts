// Development mode and `defaults.route` through a real server (docs/configuration.md "Security
// Defaults" and "Route Defaults", docs/migration.md, CHANGELOG.md). Development mode is
// `development ?? (NODE_ENV === "development")`, and it decides error redaction, `raw` validation
// issues and whether `/openapi.json` is published.
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { type ProtectedHandler, route, routeGroup } from '../../../src/index';
import { authenticate, startApp, users } from '../../harness';

/** Run `fn` with `NODE_ENV` set to `value` (deleted for `undefined`), restoring it afterwards. */
async function withNodeEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const previous = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

describe('development mode resolves to development ?? (NODE_ENV === "development")', () => {
  const rejectToken: ProtectedHandler = () => {
    throw new Error('token signature mismatch');
  };
  const routes = [
    route({ method: 'GET', path: '/boom', expose: true }, () => {
      throw new Error('db password is hunter2');
    }),
    route({ method: 'GET', path: '/guarded', expose: true, auth: true }, () => ({ ok: true })),
    route(
      {
        method: 'POST',
        path: '/orders',
        expose: true,
        schema: { input: z.object({ body: z.object({ qty: z.number() }) }) },
      },
      () => ({
        ok: true,
      })
    ),
  ];

  const cases = [
    { ids: 'CFG-DEV-002', development: undefined, nodeEnv: undefined, dev: false },
    { ids: 'CFG-DEV-003', development: undefined, nodeEnv: 'test', dev: false },
    { ids: 'CFG-DEV-002', development: undefined, nodeEnv: 'production', dev: false },
    { ids: 'CFG-DEV-001', development: undefined, nodeEnv: 'development', dev: true },
    { ids: 'CFG-DEV-004', development: false, nodeEnv: 'development', dev: false },
    { ids: 'CFG-DEV-005', development: true, nodeEnv: 'production', dev: true },
    { ids: 'CFG-DEV-005', development: true, nodeEnv: undefined, dev: true },
  ] as const;

  for (const { ids, development, nodeEnv, dev } of cases) {
    // @behaviour CFG-DEV-001 CFG-DEV-002 CFG-DEV-003 CFG-DEV-004 CFG-DEV-005
    test(`${ids}: development ${development}, NODE_ENV ${nodeEnv} -> ${dev ? 'development' : 'production'}`, async () => {
      await withNodeEnv(nodeEnv, async () => {
        await using app = await startApp({ routes, config: { development, auth: rejectToken } });

        const boom = await app.fetch('/boom');
        expect(boom.status).toBe(500);
        const boomMessage = ((await boom.json()) as { message: string }).message;

        const denied = await app.fetch('/guarded');
        expect(denied.status).toBe(401);
        const deniedMessage = ((await denied.json()) as { message: string }).message;

        const invalid = await app.fetch('/orders', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ qty: 'many' }),
        });
        expect(invalid.status).toBe(422);
        const { issues } = (await invalid.json()) as { issues: { path: unknown[]; raw?: unknown }[] };
        expect(issues.length).toBeGreaterThan(0);
        expect(issues[0]!.path).toEqual(['body', 'qty']);

        const openapi = await app.fetch('/openapi.json');

        if (dev) {
          expect(boomMessage).toContain('db password is hunter2');
          expect(deniedMessage).toContain('token signature mismatch');
          expect(issues.every((issue) => issue.raw !== undefined)).toBe(true);
          expect(openapi.status).toBe(200);
        } else {
          expect(boomMessage).toBe('Internal Server Error');
          expect(deniedMessage).toBe('Unauthorized');
          expect(issues.some((issue) => 'raw' in issue)).toBe(false);
          expect(openapi.status).toBe(404);
        }
      });
    });
  }
});

describe('defaults.route applies only where a route leaves the option unset', () => {
  // @behaviour CFG-DEFAULTS-001 CFG-DEFAULTS-007 AUTH-004
  test('defaults.route.auth: true does not apply to a route with auth: false', async () => {
    const calls = { count: 0 };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/public', expose: true, auth: false }, () => ({ route: 'public' })),
        route({ method: 'GET', path: '/private', expose: true }, (ctx) => ({
          user: (ctx.authUser as { id: string }).id,
        })),
      ],
      config: {
        defaults: { route: { auth: true } },
        auth: (ctx) => {
          calls.count += 1;
          return authenticate(ctx);
        },
      },
    });

    expect(await (await app.fetch('/public')).json()).toEqual({ route: 'public' });
    expect(calls.count).toBe(0);
    expect((await app.fetch('/private')).status).toBe(401);
    expect(await (await app.fetch('/private', { headers: users.alice.headers })).json()).toEqual({ user: 'alice' });
  });

  // @behaviour CFG-DEFAULTS-002 CFG-DEFAULTS-007 EXPOSE-001
  test('defaults.route.expose: false makes routes that omit expose answer 403, groups included', async () => {
    const runs: string[] = [];
    const handler = (name: string) => () => {
      runs.push(name);
      return { route: name };
    };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/implicit' }, handler('implicit')),
        route({ method: 'GET', path: '/explicit', expose: true }, handler('explicit')),
        routeGroup([route({ method: 'GET', path: '/grouped' }, handler('grouped'))]),
      ],
      config: { defaults: { route: { expose: false } } },
    });

    expect((await app.fetch('/implicit')).status).toBe(403);
    expect((await app.fetch('/grouped')).status).toBe(403);
    expect(await (await app.fetch('/explicit')).json()).toEqual({ route: 'explicit' });
    expect(runs).toEqual(['explicit']);
  });

  // @behaviour CFG-DEFAULTS-004 CFG-DEFAULTS-007
  test('defaults.route.validate: false skips schema.input for routes that omit validate', async () => {
    const input = z.object({ body: z.object({ qty: z.number() }) });
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/loose', expose: true, schema: { input } }, (ctx) => ({ got: ctx.content })),
        route({ method: 'POST', path: '/strict', expose: true, validate: true, schema: { input } }, () => ({
          ok: true,
        })),
      ],
      config: { defaults: { route: { validate: false } } },
    });
    const post = (path: string) =>
      app.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"qty":"many"}' });

    const loose = await post('/loose');
    expect(loose.status).toBe(200);
    expect(await loose.json()).toEqual({ got: { qty: 'many' } });
    expect((await post('/strict')).status).toBe(422);
  });

  // @behaviour CFG-DEFAULTS-005 CFG-DEFAULTS-007
  test('defaults.route.rawRequest: true leaves the body unparsed for routes that omit rawRequest', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/raw', expose: true }, async (ctx) => ({
          content: ctx.content ?? null,
          text: await ctx.request.text(),
        })),
        route({ method: 'POST', path: '/parsed', expose: true, rawRequest: false }, (ctx) => ({
          content: ctx.content,
        })),
      ],
      config: { defaults: { route: { rawRequest: true } } },
    });
    const post = (path: string) =>
      app.fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"a":1}' });

    expect(await (await post('/raw')).json()).toEqual({ content: null, text: '{"a":1}' });
    expect(await (await post('/parsed')).json()).toEqual({ content: { a: 1 } });
  });

  // @behaviour CFG-DEFAULTS-006 CFG-DEFAULTS-007
  test('defaults.route.rawResponse: true sends handler output unwrapped for routes that omit rawResponse', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/raw', expose: true }, () => 'plain words'),
        route({ method: 'GET', path: '/wrapped', expose: true, rawResponse: false }, () => 'plain words'),
      ],
      config: { defaults: { route: { rawResponse: true } } },
    });

    expect(await (await app.fetch('/raw')).text()).toBe('plain words');
    expect(await (await app.fetch('/wrapped')).text()).toBe('"plain words"');
  });
});

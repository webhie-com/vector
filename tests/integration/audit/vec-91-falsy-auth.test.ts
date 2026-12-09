// Regression tests for VEC-91 (audit CORE-2), driven through a real server started by Vector.
// Before the fix only `null`/`undefined` auth results were rejected: an auth handler returning
// `false`, `0`, `''` or another falsy value was accepted as an authenticated user (HTTP 200, the
// route handler ran with `ctx.authUser === false`). Documented contract (docs/routing.md,
// "Authentication"): any falsy result is the same `401` as `null`; any truthy result, `true`
// included, authenticates and becomes `ctx.authUser`.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { z } from 'zod';
import { createSchema, graphql, query } from '../../../src/graphql/index';
import { type ProtectedHandler, route } from '../../../src/index';
import { routerMatrix, startApp } from '../../harness';

const SECRET = 'let-me-in';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

interface Case {
  readonly label: string;
  readonly value: unknown;
}

/** Every falsy value a JavaScript function can return (`document.all` does not exist in Bun). */
const FALSY: readonly Case[] = [
  { label: 'false', value: false },
  { label: '0', value: 0 },
  { label: '-0', value: -0 },
  { label: '0n', value: 0n },
  { label: "''", value: '' },
  { label: 'NaN', value: Number.NaN },
  { label: 'null', value: null },
  { label: 'undefined', value: undefined },
];

/** Truthy results, including primitives and values that only look empty or false. */
const TRUTHY: readonly Case[] = [
  { label: 'true', value: true },
  { label: 'a user object', value: { id: 'alice' } },
  { label: '{}', value: {} },
  { label: '[]', value: [] },
  { label: "'0'", value: '0' },
  { label: "'false'", value: 'false' },
  { label: '1', value: 1 },
  { label: '-1', value: -1 },
  { label: '1n', value: 1n },
];

type Mode = 'sync' | 'async';
const MODES: readonly Mode[] = ['sync', 'async'];

/** Each case once as a plain return value and once through an async handler. */
const withModes = (cases: readonly Case[]) => cases.flatMap((c) => MODES.map((mode) => ({ ...c, mode })));

/** What the auth handler returns for the next request, and what the route handler saw. */
interface Probe {
  result: unknown;
  mode: Mode;
  /** `ctx.authUser` for every run of the route handler. */
  seen: unknown[];
}

/** Returns `probe.result` as a plain value (`sync`) or as a promise (`async`). */
const probeAuth =
  (probe: Probe): ProtectedHandler =>
  () =>
    (probe.mode === 'async' ? Promise.resolve(probe.result) : probe.result) as never;

/** A REST app with one `auth: true` route; by default its auth handler returns `probe.result`. */
async function protectedApp(
  options: { path?: string; development?: boolean; auth?: (probe: Probe) => ProtectedHandler } = {}
) {
  const probe: Probe = { result: undefined, mode: 'sync', seen: [] };
  const app = await startApp({
    routes: [
      route({ method: 'GET', path: options.path ?? '/secret', expose: true, auth: true }, (ctx) => {
        probe.seen.push(ctx.authUser);
        return { secret: true };
      }),
    ],
    config: { development: options.development ?? false, auth: (options.auth ?? probeAuth)(probe) },
  });
  return Object.assign(app, { probe });
}

/** Status, content type and body of a response, without the per-request `timestamp`. */
async function snapshot(res: Response) {
  const { timestamp: _timestamp, ...body } = (await res.json()) as Record<string, unknown>;
  return { status: res.status, contentType: res.headers.get('content-type'), body };
}

describe('VEC-91: an auth handler result is checked for truthiness', () => {
  // @behaviour AUTH-008 CTX-013
  test('original repro: auth: (ctx) => x-key === SECRET denies a request without the key', async () => {
    await using app = await protectedApp({
      auth: () => (ctx) => ctx.request.headers.get('x-key') === SECRET,
    });

    const denied = await app.fetch('/secret');
    expect(denied.status).toBe(401);
    expect(app.probe.seen).toHaveLength(0);

    const allowed = await app.fetch('/secret', { headers: { 'x-key': SECRET } });
    expect(allowed.status).toBe(200);
    expect(app.probe.seen).toEqual([true]);
  });

  // @behaviour AUTH-007 AUTH-008
  test.each(
    withModes(FALSY)
  )('a $mode auth handler returning $label gets 401 "Unauthorized" and the route does not run', async ({
    value,
    mode,
  }) => {
    await using app = await protectedApp();
    app.probe.result = value;
    app.probe.mode = mode;

    const res = await app.fetch('/secret');

    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: true, message: 'Unauthorized', statusCode: 401 });
    expect(app.probe.seen).toHaveLength(0);
  });

  // @behaviour AUTH-007 AUTH-008
  test('in development every falsy result gets the same 401 response as null', async () => {
    await using app = await protectedApp({ development: true });
    app.probe.result = null;
    const expected = await snapshot(await app.fetch('/secret'));
    expect(expected.status).toBe(401);

    for (const { value } of FALSY) {
      app.probe.result = value;
      expect(await snapshot(await app.fetch('/secret'))).toEqual(expected);
    }
    expect(app.probe.seen).toHaveLength(0);
  });

  // @behaviour CTX-013
  test.each(withModes(TRUTHY))('a $mode auth handler returning $label is accepted and becomes ctx.authUser', async ({
    value,
    mode,
  }) => {
    await using app = await protectedApp();
    app.probe.result = value;
    app.probe.mode = mode;

    const res = await app.fetch('/secret');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ secret: true });
    expect(app.probe.seen).toHaveLength(1);
    expect(app.probe.seen[0]).toBe(value);
  });

  // @behaviour AUTH-007 AUTH-008 CTX-013
  test.each(
    routerMatrix('/secret')
  )('$name: falsy results get 401, truthy results reach the route', async (variant) => {
    await using app = await protectedApp({ path: variant.route });
    const request = () => app.fetch(variant.path('42'), { method: variant.method });

    for (const { label, value, mode } of withModes(FALSY)) {
      app.probe.result = value;
      app.probe.mode = mode;
      const res = await request();
      expect({ label, mode, status: res.status }).toEqual({ label, mode, status: 401 });
    }
    expect(app.probe.seen).toHaveLength(0);

    const user = { id: 'alice' };
    app.probe.result = user;
    expect((await request()).status).toBe(200);
    app.probe.result = true;
    expect((await request()).status).toBe(200);
    expect(app.probe.seen).toEqual([user, true]);
  });

  // @behaviour AUTH-007 AUTH-008 CTX-013
  test('property: any auth result is answered 401 exactly when it is falsy', async () => {
    await using app = await protectedApp();
    // Arbitrary values (objects, arrays, strings, numbers, bigints, ...) plus every falsy value.
    const result = fc.oneof(fc.constantFrom(...FALSY.map((c) => c.value)), fc.anything({ withBigInt: true }));

    await fc.assert(
      fc.asyncProperty(result, fc.constantFrom(...MODES), async (value, mode) => {
        app.probe.result = value;
        app.probe.mode = mode;
        app.probe.seen = [];

        const res = await app.fetch('/secret');
        await res.body?.cancel();

        expect(res.status).toBe(value ? 200 : 401);
        expect(app.probe.seen).toEqual(value ? [value] : []);
      }),
      { numRuns }
    );
  });
});

describe('VEC-91: GraphQL agrees that a falsy authUser is unauthenticated', () => {
  const post = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ secret(note: "hi") }' }),
  };

  /** Resolver and async `.refine()` runs for the `auth: true` field `secret`. */
  interface Runs {
    resolver: number;
    refine: number;
  }

  function secretSchema(runs: Runs) {
    return createSchema({
      query: {
        secret: query({
          auth: true,
          schema: {
            input: z.object({
              note: z.string().refine(async () => {
                runs.refine += 1;
                return true;
              }),
            }),
            output: z.string(),
          },
          handler: () => {
            runs.resolver += 1;
            return 'classified';
          },
        }),
      },
    });
  }

  /** A public GraphQL endpoint whose `before` middleware assigns `ctx.authUser = value`. */
  async function fieldAuthApp(value: unknown) {
    const runs: Runs = { resolver: 0, refine: 0 };
    const app = await startApp({
      routes: [graphql({ schema: secretSchema(runs), explorer: false })],
      config: {
        development: false,
        before: [
          (ctx) => {
            ctx.authUser = value as never;
          },
        ],
      },
    });
    return Object.assign(app, { runs });
  }

  // @behaviour AUTH-008 GQL-AUTH-002
  test('route-level graphql({ auth: true }) answers 401 for every falsy auth result', async () => {
    const runs: Runs = { resolver: 0, refine: 0 };
    const probe: Probe = { result: undefined, mode: 'sync', seen: [] };
    await using app = await startApp({
      routes: [graphql({ schema: secretSchema(runs), auth: true, explorer: false })],
      config: { development: false, auth: probeAuth(probe) },
    });

    for (const { label, value, mode } of withModes(FALSY)) {
      probe.result = value;
      probe.mode = mode;
      const res = await app.fetch('/graphql', post);
      await res.body?.cancel();
      expect({ label, mode, status: res.status }).toEqual({ label, mode, status: 401 });
    }
    expect(runs).toEqual({ resolver: 0, refine: 0 });

    probe.result = true;
    const res = await app.fetch('/graphql', post);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { secret: 'classified' } });
    expect(runs.resolver).toBe(1);
    expect(runs.refine).toBeGreaterThan(0); // validation ran, so the 0 above means auth stopped it
  });

  // @behaviour GQL-AUTH-001 GQL-AUTH-002
  test.each(
    FALSY
  )('field-level auth: ctx.authUser = $label from a before middleware gets UNAUTHENTICATED before validation', async ({
    value,
  }) => {
    await using app = await fieldAuthApp(value);

    const res = await app.fetch('/graphql', post);

    // `secret` is non-null, so its auth error nulls the whole `data` (GraphQL spec).
    expect(await res.json()).toMatchObject({
      data: null,
      errors: [{ path: ['secret'], extensions: { code: 'UNAUTHENTICATED', http: { status: 401 } } }],
    });
    expect(app.runs).toEqual({ resolver: 0, refine: 0 });
  });

  // @behaviour GQL-AUTH-002
  test.each(TRUTHY)('field-level auth: ctx.authUser = $label from a before middleware is accepted', async ({
    value,
  }) => {
    await using app = await fieldAuthApp(value);

    const res = await app.fetch('/graphql', post);

    expect(await res.json()).toEqual({ data: { secret: 'classified' } });
    expect(app.runs.resolver).toBe(1);
    expect(app.runs.refine).toBeGreaterThan(0);
  });
});

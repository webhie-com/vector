// Thrown values and the error body, through a real server (docs/routing.md "Error Handling",
// docs/errors.md, docs/configuration.md "Security Defaults"). The same routes run in a production app
// (`development: false`) and a development app (`development: true`).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import {
  AuthenticationError,
  ConfigurationError,
  isVectorError,
  RouteNotFoundError,
  ServerError,
  ValidationError,
  VectorError,
} from '../../../src/errors/index';
import { APIError, type CorsOptions, route, type StandardSchemaV1 } from '../../../src/index';
import { routerMatrix, startApp, type TestApp } from '../../harness';
import { withTempDir } from '../../helpers/tmp';

type Thrower = () => unknown;

/** A Standard Schema whose `validate` throws instead of returning issues. */
const explodingSchema: StandardSchemaV1 = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: () => {
      throw new Error('validator exploded: secret-dsn');
    },
  },
};

const throwers: Record<string, Thrower> = {
  'plain-error': () => {
    throw new Error('db password is hunter2');
  },
  'api-bad-request': () => {
    throw APIError.badRequest('Email is required');
  },
  'api-internal': () => {
    throw APIError.internalServerError('db down');
  },
  'thrown-response': () => {
    throw new Response('teapot', { status: 418, headers: { 'x-thrown': 'yes' } });
  },
  authentication: () => {
    throw new AuthenticationError('token expired');
  },
  validation: () => {
    throw new ValidationError('email is malformed', 'email');
  },
  'route-not-found': () => {
    throw new RouteNotFoundError('/missing-thing');
  },
  server: () => {
    throw new ServerError('cache cluster unreachable');
  },
  configuration: () => {
    throw new ConfigurationError('STRIPE_KEY is not set');
  },
  string: () => {
    // oxlint-disable-next-line no-throw-literal -- ERR-009 is about thrown non-Error values
    throw 'a bare string';
  },
  number: () => {
    // oxlint-disable-next-line no-throw-literal -- ERR-009 is about thrown non-Error values
    throw 42;
  },
  object: () => {
    // oxlint-disable-next-line no-throw-literal -- ERR-009 is about thrown non-Error values
    throw { reason: 'plain object' };
  },
};

/** A before middleware that throws when the request asks it to. */
const beforeThatThrows = (ctx: { request: Request }) => {
  if (ctx.request.headers.has('x-before-throws')) throw new Error('session store is down');
};

function errorApp(development: boolean): Promise<TestApp> {
  return startApp({
    config: { development, before: [beforeThatThrows] },
    routes: [
      ...Object.entries(throwers).map(([name, thrower]) => route({ method: 'GET', path: `/throw/${name}` }, thrower)),
      route({ method: 'GET', path: '/validator-throws', schema: { input: explodingSchema } }, () => ({ ok: true })),
      route(
        {
          method: 'GET',
          path: '/not-a-schema',
          schema: { input: { parse: () => ({}) } as unknown as StandardSchemaV1 },
        },
        () => ({ ok: true })
      ),
    ],
  });
}

async function errorBody(app: TestApp, path: string, init?: RequestInit) {
  const res = await app.fetch(path, init);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const errorLogs = (app: TestApp) => app.logs.filter((entry) => entry.level === 'error').map((entry) => entry.text);

describe('outside development', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await errorApp(false);
  });
  afterAll(() => app.stop());

  // @behaviour ERR-001
  test('error bodies are { error, message, statusCode, timestamp } with an ISO-8601 timestamp', async () => {
    const res = await app.fetch('/throw/api-bad-request');
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toContain('application/json');
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['error', 'message', 'statusCode', 'timestamp']);
    expect(body).toMatchObject({ error: true, message: 'Email is required', statusCode: 400 });
    expect(new Date(body.timestamp as string).toISOString()).toBe(body.timestamp as string);
  });

  // @behaviour ERR-002
  test('a thrown Response, APIError included, is returned as-is', async () => {
    const thrown = await app.fetch('/throw/thrown-response');
    expect(thrown.status).toBe(418);
    expect(thrown.headers.get('x-thrown')).toBe('yes');
    expect(await thrown.text()).toBe('teapot');

    // APIError helpers build Responses, so even a 5xx message is not redacted.
    expect(await errorBody(app, '/throw/api-internal')).toMatchObject({
      status: 500,
      body: { message: 'db down', statusCode: 500 },
    });
  });

  // @behaviour ERR-003
  test('a thrown Error is a 500 "Internal Server Error", and the original is logged', async () => {
    const { status, body } = await errorBody(app, '/throw/plain-error');
    expect(status).toBe(500);
    expect(body).toMatchObject({ error: true, statusCode: 500, message: 'Internal Server Error' });
    expect(JSON.stringify(body)).not.toContain('hunter2');
    expect(errorLogs(app).some((line) => line.includes('db password is hunter2'))).toBe(true);
  });

  // @behaviour ERR-003 MW-008
  test('an Error thrown in a before middleware is a 500 "Internal Server Error", and the original is logged', async () => {
    const { status, body } = await errorBody(app, '/throw/string', { headers: { 'x-before-throws': '1' } });
    expect(status).toBe(500);
    expect(body).toMatchObject({ error: true, statusCode: 500, message: 'Internal Server Error' });
    expect(errorLogs(app).some((line) => line.includes('session store is down'))).toBe(true);
  });

  // @behaviour ERR-005 ERR-006
  test('vector-framework/errors classes map to their status codes and 4xx messages stay public', async () => {
    for (const [name, status, message] of [
      ['authentication', 401, 'token expired'],
      ['validation', 400, 'email is malformed'],
      ['route-not-found', 404, undefined],
    ] as const) {
      const res = await errorBody(app, `/throw/${name}`);
      expect(res.status).toBe(status);
      expect(res.body.statusCode).toBe(status);
      if (message) {
        expect(res.body.message).toBe(message);
      } else {
        expect(res.body.message).toContain('/missing-thing');
      }
    }
  });

  // @behaviour ERR-005 ERR-007
  test('5xx VectorErrors map to 500 and their messages are redacted', async () => {
    for (const name of ['server', 'configuration']) {
      const { status, body } = await errorBody(app, `/throw/${name}`);
      expect(status).toBe(500);
      expect(body).toMatchObject({ statusCode: 500, message: 'Internal Server Error' });
    }
  });

  // @behaviour ERR-009
  test('a thrown non-Error value is a 500', async () => {
    for (const name of ['string', 'number', 'object']) {
      const { status, body } = await errorBody(app, `/throw/${name}`);
      expect(status).toBe(500);
      expect(body).toMatchObject({ error: true, statusCode: 500, message: 'Internal Server Error' });
    }
  });

  // @behaviour ERR-010
  test('a schema.input validator that throws is a 500 "Internal Server Error", and the error is logged', async () => {
    const { status, body } = await errorBody(app, '/validator-throws');
    expect(status).toBe(500);
    expect(body).toMatchObject({ statusCode: 500, message: 'Internal Server Error' });
    expect(errorLogs(app).some((line) => line.includes('validator exploded: secret-dsn'))).toBe(true);
  });

  // @behaviour ERR-011
  test('a schema.input that is not a Standard Schema answers "Invalid route schema configuration"', async () => {
    const { status, body } = await errorBody(app, '/not-a-schema');
    expect(status).toBe(500);
    expect(body).toMatchObject({ statusCode: 500, message: 'Invalid route schema configuration' });
  });
});

describe('in development', () => {
  let app: TestApp;
  beforeAll(async () => {
    app = await errorApp(true);
  });
  afterAll(() => app.stop());

  // @behaviour ERR-004
  test('a thrown Error is a 500 with its original message', async () => {
    expect(await errorBody(app, '/throw/plain-error')).toMatchObject({
      status: 500,
      body: { statusCode: 500, message: 'db password is hunter2' },
    });
  });

  // @behaviour ERR-004 MW-008
  test('an Error thrown in a before middleware is a 500 with its original message', async () => {
    expect(await errorBody(app, '/throw/string', { headers: { 'x-before-throws': '1' } })).toMatchObject({
      status: 500,
      body: { statusCode: 500, message: 'session store is down' },
    });
  });

  // @behaviour ERR-007
  test('5xx VectorError messages are returned', async () => {
    expect((await errorBody(app, '/throw/server')).body.message).toBe('cache cluster unreachable');
    expect((await errorBody(app, '/throw/configuration')).body.message).toBe('STRIPE_KEY is not set');
  });

  // @behaviour ERR-011
  test('a schema.input that is not a Standard Schema keeps the same stable message', async () => {
    expect((await errorBody(app, '/not-a-schema')).body.message).toBe('Invalid route schema configuration');
  });
});

describe('errors from another bundle copy', () => {
  // A second, separately bundled copy of `vector-framework/errors`, as an app that bundles its own copy
  // would have: its classes are not the ones this server's code imported.
  const outdir = withTempDir('vec-errors-bundle-');
  let copy: {
    AuthenticationError: typeof AuthenticationError;
    ValidationError: typeof ValidationError;
    ServerError: typeof ServerError;
  };
  beforeAll(async () => {
    const dir = await outdir;
    const build = await Bun.build({
      entrypoints: [join(import.meta.dir, '..', '..', '..', 'src', 'errors', 'index.ts')],
      outdir: dir,
      target: 'bun',
    });
    expect(build.success).toBe(true);
    copy = await import(join(dir, 'index.js'));
  });

  // @behaviour ERR-008
  test('a branded error from another copy maps like a local VectorError', async () => {
    const foreign = new copy.AuthenticationError('foreign token expired');
    expect(foreign).not.toBeInstanceOf(VectorError);
    expect(isVectorError(foreign)).toBe(true);

    await using app = await startApp({
      config: { development: false },
      routes: [
        route({ method: 'GET', path: '/auth', expose: true }, () => {
          throw new copy.AuthenticationError('foreign token expired');
        }),
        route({ method: 'GET', path: '/validation', expose: true }, () => {
          throw new copy.ValidationError('foreign field', 'email');
        }),
        route({ method: 'GET', path: '/server', expose: true }, () => {
          throw new copy.ServerError('foreign outage');
        }),
      ],
    });
    expect(await errorBody(app, '/auth')).toMatchObject({ status: 401, body: { message: 'foreign token expired' } });
    expect(await errorBody(app, '/validation')).toMatchObject({ status: 400, body: { message: 'foreign field' } });
    expect(await errorBody(app, '/server')).toMatchObject({ status: 500, body: { message: 'Internal Server Error' } });
  });
});

describe('a Response sent twice', () => {
  const ALLOWED_ORIGIN = 'https://app.example';
  const DISALLOWED_ORIGIN = 'https://evil.invalid';
  const CORS_HEADERS = [
    'access-control-allow-origin',
    'access-control-allow-methods',
    'access-control-allow-headers',
    'access-control-expose-headers',
    'access-control-max-age',
    'access-control-allow-credentials',
    'vary',
  ] as const;

  const pickCorsHeaders = (res: Response) =>
    Object.fromEntries(CORS_HEADERS.map((name) => [name, res.headers.get(name)]));
  const headersWithoutDate = (res: Response) =>
    Object.fromEntries([...res.headers].filter(([name]) => name !== 'date'));

  const corsCases: [string, boolean | CorsOptions, string, boolean][] = [
    ['cors: true', true, '*', false],
    ['a fixed origin', { origin: ALLOWED_ORIGIN }, ALLOWED_ORIGIN, false],
    ['an origin list', { origin: [ALLOWED_ORIGIN] }, ALLOWED_ORIGIN, true],
    ['an origin predicate', { origin: (origin) => origin.endsWith('.example') }, ALLOWED_ORIGIN, true],
  ];

  for (const variant of routerMatrix('/once').filter(({ method }) => method === 'GET')) {
    const controlRoute = routerMatrix('/boom').find((v) => v.method === 'GET' && v.router === variant.router)!;
    for (const how of ['returns', 'throws'] as const) {
      for (const [corsName, cors, expectedAllowOrigin, checksDisallowed] of corsCases) {
        // @behaviour ERR-012
        test(`${variant.name}, ${corsName}: a route that ${how} one Response twice answers GET and HEAD with a 500 carrying per-request CORS`, async () => {
          const reused = new Response('first and only', { headers: { 'content-type': 'text/plain' } });
          await using app = await startApp({
            routes: [
              route({ method: 'GET', path: variant.route, expose: true }, () => {
                if (how === 'throws') throw reused;
                return reused;
              }),
              route({ method: 'GET', path: controlRoute.route, expose: true }, () => {
                throw new Error('control failure');
              }),
            ],
            config: { cors, development: false },
          });
          const send = (method: 'GET' | 'HEAD' = 'GET', origin = ALLOWED_ORIGIN) =>
            app.fetch(variant.path('1'), { method, headers: { origin } });

          const first = await send();
          expect(first.status).toBe(200);
          expect(await first.text()).toBe('first and only');

          const control = await app.fetch(controlRoute.path('1'), { headers: { origin: ALLOWED_ORIGIN } });
          expect(control.status).toBe(500);
          await control.text();

          const second = await send();
          expect(second.status).toBe(500);
          const secondText = await second.text();
          expect(JSON.parse(secondText)).toMatchObject({
            error: true,
            statusCode: 500,
            message: 'Internal Server Error',
          });
          expect(second.headers.get('access-control-allow-origin')).toBe(expectedAllowOrigin);
          expect(pickCorsHeaders(second)).toEqual(pickCorsHeaders(control));

          const head = await send('HEAD');
          expect(head.status).toBe(500);
          expect(await head.text()).toBe('');
          expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(secondText)));
          expect(headersWithoutDate(head)).toEqual(headersWithoutDate(second));

          if (checksDisallowed) {
            const disallowed = await send('GET', DISALLOWED_ORIGIN);
            expect(disallowed.status).toBe(500);
            expect(disallowed.headers.get('access-control-allow-origin')).toBeNull();
            expect(disallowed.headers.get('vary')).toContain('Origin');
            await disallowed.text();
          }

          const logged = app.logs.filter(({ level }) => level === 'error').map(({ text }) => text);
          expect(logged).toContainEqual(expect.stringMatching(/Route handler error:.*Response body already used/s));
        });
      }
    }
  }

  for (const variant of routerMatrix('/head-first').filter(({ method }) => method === 'GET')) {
    // @behaviour ERR-012
    test(`${variant.name}: a HEAD consumes a Response so a following GET or HEAD answers 500 with per-request CORS`, async () => {
      for (const secondMethod of ['GET', 'HEAD'] as const) {
        const reused = new Response('first and only', { headers: { 'content-type': 'text/plain' } });
        await using app = await startApp({
          routes: [route({ method: 'GET', path: variant.route, expose: true }, () => reused)],
          config: { cors: { origin: [ALLOWED_ORIGIN] }, development: false },
        });
        const first = await app.fetch(variant.path('1'), {
          method: 'HEAD',
          headers: { origin: ALLOWED_ORIGIN },
        });
        expect(first.status).toBe(200);
        expect(first.headers.get('content-length')).toBe(String(Buffer.byteLength('first and only')));
        expect(await first.text()).toBe('');

        const second = await app.fetch(variant.path('1'), {
          method: secondMethod,
          headers: { origin: ALLOWED_ORIGIN },
        });
        expect(second.status).toBe(500);
        expect(second.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
        expect(second.headers.get('content-type')).toContain('application/json');
        const body = await second.text();
        if (secondMethod === 'HEAD') {
          expect(body).toBe('');
          expect(Number(second.headers.get('content-length'))).toBeGreaterThan(0);
        } else {
          expect(JSON.parse(body)).toMatchObject({ error: true, statusCode: 500, message: 'Internal Server Error' });
        }
        expect(errorLogs(app)).toContainEqual(expect.stringMatching(/Response body already used/));
      }
    });
  }

  // @behaviour ERR-012
  test('in development mode, a reused Response exposes the Response body already used message on GET and matches Content-Length on HEAD', async () => {
    const reused = new Response('once');
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/dev-once', expose: true }, () => reused)],
      config: { development: true, cors: { origin: [ALLOWED_ORIGIN] } },
    });

    const first = await app.fetch('/dev-once', { headers: { origin: ALLOWED_ORIGIN } });
    expect(first.status).toBe(200);
    expect(await first.text()).toBe('once');

    const second = await app.fetch('/dev-once', { headers: { origin: ALLOWED_ORIGIN } });
    expect(second.status).toBe(500);
    const secondText = await second.text();
    expect(JSON.parse(secondText)).toMatchObject({
      error: true,
      statusCode: 500,
      message: expect.stringContaining('Response body already used'),
    });
    expect(second.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);

    const head = await app.fetch('/dev-once', { method: 'HEAD', headers: { origin: ALLOWED_ORIGIN } });
    expect(head.status).toBe(500);
    expect(await head.text()).toBe('');
    expect(head.headers.get('content-length')).toBe(String(Buffer.byteLength(secondText)));
    expect(headersWithoutDate(head)).toEqual(headersWithoutDate(second));
  });

  // @behaviour ERR-012
  test('streamed, pre-consumed, custom content-type, before and after middleware reused Responses all answer 500 with per-request CORS', async () => {
    const streamed = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('streamed'));
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/plain' } }
    );
    const textOnce = new Response('plain');
    const beforeOnce = new Response('from before', { status: 403 });
    const afterSeenStatuses: number[] = [];

    await using app = await startApp({
      config: {
        development: false,
        cors: { origin: [ALLOWED_ORIGIN] },
        before: [
          (ctx) => {
            if (ctx.request.headers.has('x-before-once')) return beforeOnce;
            return undefined;
          },
        ],
        after: [
          async (res, ctx) => {
            afterSeenStatuses.push(res.status);
            if (ctx.request.headers.has('x-after-consume')) {
              await res.text();
              return res;
            }
            res.headers.set('x-after', 'ran');
            return res;
          },
        ],
      },
      routes: [
        route({ method: 'GET', path: '/stream-once', expose: true }, () => streamed),
        route({ method: 'GET', path: '/pre-consumed', expose: true }, async () => {
          const res = new Response('already read');
          await res.text();
          return res;
        }),
        route({ method: 'GET', path: '/text-once', expose: true, responseContentType: 'text/plain' }, () => textOnce),
        route({ method: 'GET', path: '/normal', expose: true }, () => ({ ok: true })),
      ],
    });

    // Streamed Response reused across GET -> GET and HEAD
    expect(await (await app.fetch('/stream-once', { headers: { origin: ALLOWED_ORIGIN } })).text()).toBe('streamed');
    const streamSecond = await app.fetch('/stream-once', { headers: { origin: ALLOWED_ORIGIN } });
    expect(streamSecond.status).toBe(500);
    expect(streamSecond.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(streamSecond.headers.get('x-after')).toBe('ran');
    const streamSecondText = await streamSecond.text();
    // `after` middleware saw the 500 response, not the stale 200.
    expect(afterSeenStatuses.at(-1)).toBe(500);

    const streamHead = await app.fetch('/stream-once', { method: 'HEAD', headers: { origin: ALLOWED_ORIGIN } });
    expect(streamHead.status).toBe(500);
    expect(await streamHead.text()).toBe('');
    expect(streamHead.headers.get('content-length')).toBe(String(Buffer.byteLength(streamSecondText)));
    expect(streamHead.headers.get('x-after')).toBe('ran');
    expect(streamHead.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);

    // Pre-consumed Response fails on the very first request
    const preConsumed = await app.fetch('/pre-consumed', { headers: { origin: ALLOWED_ORIGIN } });
    expect(preConsumed.status).toBe(500);
    expect(preConsumed.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(await preConsumed.json()).toMatchObject({ error: true, statusCode: 500, message: 'Internal Server Error' });

    // Custom responseContentType respected
    expect(await (await app.fetch('/text-once', { headers: { origin: ALLOWED_ORIGIN } })).text()).toBe('plain');
    const textSecond = await app.fetch('/text-once', { headers: { origin: ALLOWED_ORIGIN } });
    expect(textSecond.status).toBe(500);
    expect(textSecond.headers.get('content-type')).toContain('text/plain');
    expect(textSecond.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);

    // `before` middleware returning a reused Response
    const beforeFirst = await app.fetch('/normal', {
      headers: { origin: ALLOWED_ORIGIN, 'x-before-once': '1' },
    });
    expect(beforeFirst.status).toBe(403);
    expect(await beforeFirst.text()).toBe('from before');
    const beforeSecond = await app.fetch('/normal', {
      headers: { origin: ALLOWED_ORIGIN, 'x-before-once': '1' },
    });
    expect(beforeSecond.status).toBe(500);
    expect(beforeSecond.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);

    // `after` middleware consuming the response body without cloning (matched route + unmatched 404)
    const afterMatched = await app.fetch('/normal', {
      headers: { origin: ALLOWED_ORIGIN, 'x-after-consume': '1' },
    });
    expect(afterMatched.status).toBe(500);
    expect(afterMatched.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(await afterMatched.json()).toMatchObject({ error: true, statusCode: 500, message: 'Internal Server Error' });

    const afterUnmatched = await app.fetch('/does-not-exist', {
      headers: { origin: ALLOWED_ORIGIN, 'x-after-consume': '1' },
    });
    expect(afterUnmatched.status).toBe(500);
    expect(afterUnmatched.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
    expect(await afterUnmatched.json()).toMatchObject({
      error: true,
      statusCode: 500,
      message: 'Internal Server Error',
    });
  });

  // @behaviour ERR-012
  test('fake-prototype and throwing-bodyUsed Proxy Responses (returned, thrown, or from after middleware) answer with Vector JSON 500 and per-request CORS', async () => {
    const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');
    const makeThrowingInspectError = (): Error => {
      const err = new Error('uninspectable failure');
      Object.defineProperty(err, INSPECT_CUSTOM, {
        value: () => {
          throw new Error('custom inspect exploded');
        },
      });
      return err;
    };
    const makeThrowingBodyUsedProxy = (mode: 'error' | 'self' | 'inspect'): Response => {
      const proxy: Response = new Proxy(new Response('proxied'), {
        get(target, prop, receiver) {
          if (prop === 'bodyUsed') {
            if (mode === 'self') {
              // oxlint-disable-next-line no-throw-literal -- testing self-throwing Proxy(Response)
              throw proxy;
            }
            if (mode === 'inspect') {
              throw makeThrowingInspectError();
            }
            throw new Error('bodyUsed getter exploded');
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      return proxy;
    };

    for (const cors of [
      { origin: [ALLOWED_ORIGIN] },
      { origin: (origin: string) => origin.endsWith('.example') },
    ] as CorsOptions[]) {
      const afterCounts = new Map<string, number>();
      await using app = await startApp({
        config: {
          development: false,
          cors,
          after: [
            (res, ctx) => {
              const tag = ctx.request.headers.get('x-after-hostile');
              if (tag) {
                afterCounts.set(tag, (afterCounts.get(tag) ?? 0) + 1);
                if (tag === 'fake-proto' || tag === 'fake-proto-404') {
                  return Object.create(Response.prototype) as Response;
                }
                if (tag === 'self-proxy' || tag === 'self-proxy-404') {
                  return makeThrowingBodyUsedProxy('self');
                }
                if (tag === 'inspect-proxy' || tag === 'inspect-proxy-404') {
                  return makeThrowingBodyUsedProxy('inspect');
                }
              }
              return res;
            },
          ],
        },
        routes: [
          ...routerMatrix('/fake-proto')
            .filter(({ method }) => method === 'GET')
            .map((v) =>
              route({ method: 'GET', path: v.route, expose: true }, () => {
                throw Object.create(Response.prototype);
              })
            ),
          route({ method: 'GET', path: '/return-proxy-err', expose: true }, () => makeThrowingBodyUsedProxy('error')),
          route({ method: 'GET', path: '/throw-proxy-err', expose: true }, () => {
            throw makeThrowingBodyUsedProxy('error');
          }),
          route({ method: 'GET', path: '/return-self-proxy', expose: true }, () => makeThrowingBodyUsedProxy('self')),
          route({ method: 'GET', path: '/throw-self-proxy', expose: true }, () => {
            throw makeThrowingBodyUsedProxy('self');
          }),
          route({ method: 'GET', path: '/throw-inspect-err', expose: true }, () => {
            throw makeThrowingInspectError();
          }),
          route({ method: 'GET', path: '/return-inspect-proxy', expose: true }, () =>
            makeThrowingBodyUsedProxy('inspect')
          ),
          route({ method: 'GET', path: '/throw-inspect-proxy', expose: true }, () => {
            throw makeThrowingBodyUsedProxy('inspect');
          }),
          route({ method: 'GET', path: '/ok', expose: true }, () => ({ ok: true })),
        ],
      });

      const expectJson500WithCors = async (path: string, headers: Record<string, string> = {}) => {
        const res = await app.fetch(path, { headers: { origin: ALLOWED_ORIGIN, ...headers } });
        expect(res.status).toBe(500);
        expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
        expect(res.headers.get('content-type')).toContain('application/json');
        const text = await res.text();
        expect(JSON.parse(text)).toMatchObject({
          error: true,
          statusCode: 500,
          message: 'Internal Server Error',
        });

        const disallowed = await app.fetch(path, { headers: { origin: DISALLOWED_ORIGIN, ...headers } });
        expect(disallowed.status).toBe(500);
        expect(disallowed.headers.get('access-control-allow-origin')).toBeNull();
        expect(disallowed.headers.get('vary')).toContain('Origin');
        await disallowed.text();
      };

      // Thrown Object.create(Response.prototype) on both native and JS routers
      for (const variant of routerMatrix('/fake-proto').filter(({ method }) => method === 'GET')) {
        await expectJson500WithCors(variant.path('1'));
      }

      // Returned & thrown Proxy(Response) whose bodyUsed getter throws (including self-throwing and throwing inspect.custom)
      for (const path of [
        '/return-proxy-err',
        '/throw-proxy-err',
        '/return-self-proxy',
        '/throw-self-proxy',
        '/throw-inspect-err',
        '/return-inspect-proxy',
        '/throw-inspect-proxy',
      ]) {
        await expectJson500WithCors(path);
      }

      // `after` middleware returning fake-prototype / throwing-bodyUsed Proxy on matched and unmatched 404 routes
      for (const [path, tag] of [
        ['/ok', 'fake-proto'],
        ['/ok', 'self-proxy'],
        ['/ok', 'inspect-proxy'],
        ['/unmatched-hostile', 'fake-proto-404'],
        ['/unmatched-hostile', 'self-proxy-404'],
        ['/unmatched-hostile', 'inspect-proxy-404'],
      ] as const) {
        afterCounts.clear();
        const res = await app.fetch(path, { headers: { origin: ALLOWED_ORIGIN, 'x-after-hostile': tag } });
        expect(res.status).toBe(500);
        expect(res.headers.get('access-control-allow-origin')).toBe(ALLOWED_ORIGIN);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(await res.json()).toMatchObject({
          error: true,
          statusCode: 500,
          message: 'Internal Server Error',
        });
        expect(afterCounts.get(tag)).toBe(1);
      }
    }
  });
});

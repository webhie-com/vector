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
  // The server's error handler builds the 500 without the request, so only request-independent CORS applies.
  const corsCases: [string, boolean | CorsOptions, string | null][] = [
    ['cors: true', true, '*'],
    ['an origin list', { origin: ['https://app.example'] }, null],
  ];
  for (const variant of routerMatrix('/once').filter(({ method }) => method === 'GET')) {
    for (const how of ['returns', 'throws'] as const) {
      for (const [corsName, cors, allowOrigin] of corsCases) {
        // @behaviour ERR-012
        test(`${variant.name}, ${corsName}: a route that ${how} one Response object twice answers the second GET with a plain-text 500`, async () => {
          const reused = new Response('first and only', { headers: { 'content-type': 'text/plain' } });
          await using app = await startApp({
            routes: [
              route({ method: 'GET', path: variant.route, expose: true }, () => {
                if (how === 'throws') throw reused;
                return reused;
              }),
            ],
            config: { cors },
          });
          const send = () => app.fetch(variant.path('1'), { headers: { origin: 'https://app.example' } });

          const first = await send();
          expect(first.status).toBe(200);
          expect(await first.text()).toBe('first and only');

          const second = await send();
          expect(second.status).toBe(500);
          expect(await second.text()).toBe('Internal Server Error');
          expect(second.headers.get('access-control-allow-origin')).toBe(allowOrigin);
          const logged = app.logs.filter(({ level }) => level === 'error').map(({ text }) => text);
          expect(logged).toContainEqual(expect.stringMatching(/Server error:.*Response body already used/s));
        });
      }
    }
  }
});

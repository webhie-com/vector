// Audit regressions for VEC-89 (route cache isolation), driven through a real server started by Vector.
// CACHE-2: a request whose `ctx.authUser` is set but carries no identity used the shared `anonymous`
// entry on routes without `auth`. CACHE-3: responses with a `Vary` header naming a request header
// other than `Accept-Encoding` were stored and replayed to requests that differ in that header.
// Every bypass is paired with a control showing that the same route still caches where it should, so
// switching caching off cannot make these tests pass.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { type CacheOptions, createResponse, route } from '../../../src/index';
import { type LogEntry, type RouterVariant, routerMatrix, servedBy, startApp } from '../../harness';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

const keyKinds: { name: string; cache: CacheOptions }[] = [
  { name: 'default key', cache: { ttl: 60 } },
  { name: "string key 'profile'", cache: { ttl: 60, key: 'profile' } },
  { name: "function key () => 'profile'", cache: { ttl: 60, key: () => 'profile' } },
];

type AuthUserPayload = (name: string) => unknown;
type IdentityResolver = (authUser: unknown) => string | null | undefined;

/**
 * A `before` middleware standing in for optional auth: when the request names a user in `x-user`, it
 * sets `ctx.authUser = payload(name)`; otherwise it leaves `ctx.authUser` unset.
 */
const signIn = (payload: AuthUserPayload) => (ctx: { request: Request }) => {
  const name = ctx.request.headers.get('x-user');
  if (name !== null) {
    (ctx as { authUser?: unknown }).authUser = payload(name);
  }
};

/** The user a request came from (`-` for none), echoed in a header so the HEAD variant sees it too. */
const whoami = (ctx: { request: Request }) => {
  const name = ctx.request.headers.get('x-user') ?? '-';
  return createResponse(200, { user: name }, { headers: { 'x-user': name, 'x-served-by': servedBy(ctx.request) } });
};

const bypassWarnings = (logs: LogEntry[]) =>
  logs.filter((entry) => entry.level === 'warn' && entry.text.includes('cache bypassed'));

/**
 * A one-route app without `auth` whose handler runs are counted. `send(name)` requests it as `name`
 * (anonymously without one) and returns the user the response was made for.
 */
async function profileApp(options: {
  routePath?: string;
  requestPath?: string;
  method?: 'GET' | 'HEAD';
  router?: string;
  cache: CacheOptions;
  payload: AuthUserPayload;
  cacheIdentity?: IdentityResolver;
}) {
  const runs = { count: 0 };
  const app = await startApp({
    routes: [
      route({ method: 'GET', path: options.routePath ?? '/profile', expose: true, cache: options.cache }, (ctx) => {
        runs.count += 1;
        return whoami(ctx);
      }),
    ],
    config: { before: [signIn(options.payload)], cacheIdentity: options.cacheIdentity },
  });
  const send = async (name?: string) => {
    const response = await app.fetch(options.requestPath ?? '/profile', {
      method: options.method ?? 'GET',
      headers: name === undefined ? undefined : { 'x-user': name },
    });
    expect(response.status).toBe(200);
    if (options.router) {
      expect(response.headers.get('x-served-by')).toBe(options.router);
    }
    return response.headers.get('x-user');
  };
  return Object.assign(app, { runs, send });
}

describe('CACHE-2: authUser without an identity on a route without auth (VEC-89)', () => {
  for (const kind of keyKinds) {
    for (const variant of routerMatrix('/profile')) {
      const appFor = (payload: AuthUserPayload) =>
        profileApp({
          routePath: variant.route,
          requestPath: variant.path('me'),
          method: variant.method,
          router: variant.router,
          cache: kind.cache,
          payload,
        });

      // @behaviour CACHE-039 CACHE-033
      test(`${kind.name}, ${variant.name}: authUser { name } is never served another user's or the anonymous entry`, async () => {
        await using app = await appFor((name) => ({ name }));

        expect(await app.send('alice')).toBe('alice');
        expect(await app.send('bob')).toBe('bob');
        expect(await app.send()).toBe('-');
        expect(await app.send('alice')).toBe('alice');
        expect(app.runs.count).toBe(4); // nothing an identity-less request did was read from or written to the cache
        expect(await app.send()).toBe('-');
        expect(app.runs.count).toBe(4); // the anonymous entry still works
        const warnings = bypassWarnings(app.logs);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]!.text).toContain('cache bypassed for GET /profile');
      });

      // @behaviour CACHE-033 CACHE-030
      test(`${kind.name}, ${variant.name}: control: unset or null authUser shares anonymous, an id gets its own entry`, async () => {
        // `-` stands for "set authUser to null"; anything else is the user's id.
        await using app = await appFor((name) => (name === '-' ? null : { id: name }));

        expect(await app.send()).toBe('-');
        expect(await app.send('-')).toBe('-');
        expect(app.runs.count).toBe(1); // unset and null authUser share the anonymous entry
        expect(await app.send('alice')).toBe('alice');
        expect(await app.send('alice')).toBe('alice');
        expect(await app.send('bob')).toBe('bob');
        expect(app.runs.count).toBe(3); // alice's repeat came from her own entry
        expect(bypassWarnings(app.logs)).toEqual([]);
      });

      // A user may well be called "anonymous"; their identity must never equal the no-user marker.
      const anonymousIdentity: [string, { payload: AuthUserPayload; cacheIdentity?: IdentityResolver }][] = [
        ["id: 'anonymous'", { payload: (name) => ({ id: 'anonymous', name }) }],
        ["sub: 'anonymous'", { payload: (name) => ({ sub: 'anonymous', name }) }],
        ["userId: 'anonymous'", { payload: (name) => ({ userId: 'anonymous', name }) }],
        [
          "cacheIdentity returning 'anonymous'",
          { payload: (name) => ({ id: name }), cacheIdentity: (authUser) => (authUser ? 'anonymous' : undefined) },
        ],
      ];
      for (const [label, identity] of anonymousIdentity) {
        // @behaviour CACHE-033
        test(`${kind.name}, ${variant.name}: a user with ${label} and anonymous visitors never share an entry`, async () => {
          // Both orders: whoever comes first fills the entry the other must not read.
          for (const first of ['mallory', undefined]) {
            await using app = await profileApp({
              routePath: variant.route,
              requestPath: variant.path('me'),
              method: variant.method,
              router: variant.router,
              cache: kind.cache,
              ...identity,
            });
            const second = first === undefined ? 'mallory' : undefined;

            expect(await app.send(first)).toBe(first ?? '-');
            expect(await app.send(second)).toBe(second ?? '-');
            expect(await app.send(first)).toBe(first ?? '-');
            expect(await app.send(second)).toBe(second ?? '-');
            expect(app.runs.count).toBe(2); // each has its own entry, and each repeat was a hit
          }
        });
      }
    }
  }

  // @behaviour CACHE-030
  test('control: numeric and bigint identities, 0 included, each get their own entry', async () => {
    const ids: Record<string, unknown> = { alice: { id: 0 }, bob: { sub: 1 }, carol: { userId: 12n } };
    await using app = await profileApp({ cache: { ttl: 60 }, payload: (name) => ids[name] });

    for (const name of ['alice', 'bob', 'carol', 'alice', 'bob', 'carol']) {
      expect(await app.send(name)).toBe(name);
    }
    expect(await app.send()).toBe('-');
    expect(app.runs.count).toBe(4); // three users and anonymous; every repeat was a hit
    expect(bypassWarnings(app.logs)).toEqual([]);
  });

  // Everything a middleware may put in ctx.authUser, other than null/undefined, that has no id, sub
  // or userId. Only null and undefined mean "no user".
  const identityLess: [string, AuthUserPayload][] = [
    ['an object without id, sub or userId', (name) => ({ name, email: `${name}@example.com` })],
    [
      'an object whose id, sub and userId are null or undefined',
      (name) => ({ id: null, sub: undefined, userId: null, name }),
    ],
    ['an empty object', () => ({})],
    ['an array', (name) => [name]],
    ['a string', (name) => name],
    ['a number', () => 42],
    ['true', () => true],
    ['false', () => false],
    ['0', () => 0],
    ["''", () => ''],
    // Claims that are present but cannot name one user: empty, non-primitive, boolean or NaN.
    ['an empty id (even with a sub)', (name) => ({ id: '', sub: name })],
    ['an empty sub', () => ({ sub: '' })],
    ['an object id', (name) => ({ id: { name } })],
    ['an array userId', (name) => ({ userId: [name] })],
    ['a boolean id', () => ({ id: true })],
    ['a NaN id', () => ({ id: Number.NaN })],
  ];
  for (const kind of keyKinds) {
    for (const [label, payload] of identityLess) {
      // @behaviour CACHE-039
      test(`${kind.name}: authUser as ${label} bypasses the cache with one warning`, async () => {
        await using app = await profileApp({ cache: kind.cache, payload });

        expect(await app.send('alice')).toBe('alice');
        expect(await app.send('bob')).toBe('bob');
        expect(await app.send('alice')).toBe('alice');
        expect(await app.send()).toBe('-');
        expect(await app.send('bob')).toBe('bob');
        expect(app.runs.count).toBe(5);
        expect(await app.send()).toBe('-');
        expect(app.runs.count).toBe(5); // anonymous requests still share an entry
        expect(bypassWarnings(app.logs)).toHaveLength(1);
      });
    }
  }

  for (const kind of keyKinds) {
    // @behaviour CACHE-039 CACHE-031
    test(`${kind.name}: cacheIdentity returning null or undefined for a set authUser bypasses the cache`, async () => {
      // Identity is the tenant. alice has no tenant (the resolver returns undefined), bob's is null;
      // neither has an identity, even though both have an id.
      const tenantOf: IdentityResolver = (authUser) => (authUser as { tenant?: string | null } | undefined)?.tenant;
      await using app = await profileApp({
        cache: kind.cache,
        payload: (name) =>
          name.includes('@')
            ? { id: name, tenant: name.split('@')[1] }
            : name === 'bob'
              ? { id: name, tenant: null }
              : { id: name },
        cacheIdentity: tenantOf,
      });

      expect(await app.send('alice')).toBe('alice');
      expect(await app.send('bob')).toBe('bob');
      expect(app.runs.count).toBe(2);
      expect(await app.send('carol@acme')).toBe('carol@acme');
      expect(await app.send('dave@acme')).toBe('carol@acme'); // one tenant, one entry
      expect(app.runs.count).toBe(3);
      expect(await app.send()).toBe('-');
      expect(await app.send()).toBe('-');
      expect(app.runs.count).toBe(4); // no authUser: anonymous, even though cacheIdentity returns undefined
      expect(bypassWarnings(app.logs)).toHaveLength(1);
    });
  }

  for (const kind of keyKinds) {
    for (const [label, result] of [
      ["''", ''],
      ['an object', { tenant: 'acme' }],
      ['NaN', Number.NaN],
      ['true', true],
    ] as const) {
      // @behaviour CACHE-039 CACHE-031
      test(`${kind.name}: cacheIdentity returning ${label} for a set authUser bypasses the cache`, async () => {
        await using app = await profileApp({
          cache: kind.cache,
          payload: (name) => ({ id: name }),
          // Typed as string | null | undefined; plain JavaScript configs can return anything.
          cacheIdentity: (authUser) => (authUser ? result : undefined) as string | undefined,
        });

        expect(await app.send('alice')).toBe('alice');
        expect(await app.send('bob')).toBe('bob');
        expect(await app.send('alice')).toBe('alice');
        expect(app.runs.count).toBe(3);
        expect(await app.send()).toBe('-');
        expect(await app.send()).toBe('-');
        expect(app.runs.count).toBe(4); // anonymous requests still share an entry
        expect(bypassWarnings(app.logs)).toHaveLength(1);
      });
    }
  }

  // @behaviour CACHE-039
  test('the warning is logged once per route and says how to give the request an identity', async () => {
    const runs = { count: 0 };
    const handler = (ctx: { request: Request }) => {
      runs.count += 1;
      return whoami(ctx);
    };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/a', expose: true, cache: 60 }, handler),
        route({ method: 'GET', path: '/b/:id', expose: true, cache: { ttl: 60, key: 'b' } }, handler),
      ],
      config: { before: [signIn((name) => ({ name }))] },
    });

    for (const path of ['/a', '/b/1', '/a', '/b/2']) {
      for (const name of ['alice', 'bob']) {
        const response = await app.fetch(path, { headers: { 'x-user': name } });
        expect(response.headers.get('x-user')).toBe(name);
      }
    }

    expect(runs.count).toBe(8);
    const warnings = bypassWarnings(app.logs).map((entry) => entry.text);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('cache bypassed for GET /a:');
    expect(warnings[1]).toContain('cache bypassed for GET /b/:id:');
    for (const warning of warnings) {
      for (const advice of ['id', 'sub', 'userId', 'cacheIdentity']) {
        expect(warning).toContain(advice);
      }
    }
  });
});

describe('CACHE-3: responses that vary on a request header (VEC-89)', () => {
  /** A route whose response sets `vary`, with counted handler runs; `get(headers)` requests it. */
  async function varyApp(variant: RouterVariant) {
    const runs = { count: 0 };
    const app = await startApp({
      routes: [
        route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, (ctx) => {
          runs.count += 1;
          const greeting = ctx.request.headers.get('accept-language')?.startsWith('fr') ? 'bonjour' : 'hello';
          return createResponse(
            200,
            { greeting },
            {
              headers: {
                vary: ctx.request.headers.get('x-vary') ?? 'Accept-Language',
                'x-greeting': greeting,
                'x-served-by': servedBy(ctx.request),
              },
            }
          );
        }),
      ],
    });
    const get = async (headers: Record<string, string>) => {
      const response = await app.fetch(variant.path('home'), { method: variant.method, headers });
      expect(response.status).toBe(200);
      expect(response.headers.get('x-served-by')).toBe(variant.router);
      return response;
    };
    return Object.assign(app, { runs, get });
  }

  for (const variant of routerMatrix('/greeting')) {
    // @behaviour CACHE-040
    test(`${variant.name}: a Vary: Accept-Language response in French is never served to an English request`, async () => {
      await using app = await varyApp(variant);

      expect((await app.get({ 'accept-language': 'fr-FR' })).headers.get('x-greeting')).toBe('bonjour');
      expect((await app.get({ 'accept-language': 'en-US' })).headers.get('x-greeting')).toBe('hello');
      expect((await app.get({ 'accept-language': 'fr-FR' })).headers.get('x-greeting')).toBe('bonjour');
      expect(app.runs.count).toBe(3);
    });

    for (const vary of ['*', 'Cookie', 'Authorization', 'Accept-Language']) {
      // @behaviour CACHE-040
      test(`${variant.name}: a Vary: ${vary} response is returned to the caller but not stored`, async () => {
        await using app = await varyApp(variant);

        for (let i = 0; i < 2; i += 1) {
          const response = await app.get({ 'x-vary': vary });
          expect(response.headers.get('vary')).toBe(vary);
          expect(response.headers.get('x-greeting')).toBe('hello');
        }
        expect(app.runs.count).toBe(2); // the second request re-ran the handler
      });
    }

    // @behaviour CACHE-041
    test(`${variant.name}: control: a Vary: Accept-Encoding response is still cached`, async () => {
      await using app = await varyApp(variant);

      expect((await app.get({ 'x-vary': 'Accept-Encoding' })).headers.get('vary')).toBe('Accept-Encoding');
      const hit = await app.get({ 'x-vary': 'Accept-Encoding' });
      expect(hit.headers.get('vary')).toBe('Accept-Encoding');
      expect(hit.headers.get('x-greeting')).toBe('hello');
      expect(app.runs.count).toBe(1); // the repeat came from the cache
    });
  }

  for (const [lines, stored] of [
    [['Accept-Encoding', 'Accept-Language'], false],
    [['Accept-Encoding', 'accept-encoding'], true],
  ] as const) {
    // @behaviour CACHE-040 CACHE-041
    test(`Vary sent as two header lines (${lines.join(' / ')}) is ${stored ? 'cached' : 'not stored'}`, async () => {
      let runs = 0;
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: '/two-lines', expose: true, cache: 60 }, () => {
            runs += 1;
            return new Response('{}', {
              headers: [['content-type', 'application/json'], ...lines.map((line): [string, string] => ['vary', line])],
            });
          }),
        ],
      });

      for (let i = 0; i < 2; i += 1) {
        const response = await app.fetch('/two-lines');
        expect(response.status).toBe(200);
        expect(response.headers.get('vary')).toBe(lines.join(', '));
      }
      expect(runs).toBe(stored ? 1 : 2);
    });
  }

  /** A `GET /vary/:n` route that sets `vary` to the request's `x-vary` header; runs counted per `n`. */
  async function echoVaryApp() {
    const runs = new Map<string, number>();
    const app = await startApp({
      routes: [
        route({ method: 'GET', path: '/vary/:n', expose: true, cache: 60 }, (ctx) => {
          const n = String(ctx.params.n);
          runs.set(n, (runs.get(n) ?? 0) + 1);
          return createResponse(200, { n }, { headers: { vary: ctx.request.headers.get('x-vary') ?? '' } });
        }),
      ],
      config: { memoryCache: { maxEntries: 1_000_000 } },
    });
    let next = 0;
    /** Two requests for a fresh URL whose response carries `Vary: vary`; resolves to the handler runs. */
    const runsForTwoRequests = async (vary: string) => {
      const n = String((next += 1));
      for (let i = 0; i < 2; i += 1) {
        const response = await app.fetch(`/vary/${n}`, { headers: { 'x-vary': vary } });
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ n });
      }
      return runs.get(n);
    };
    return Object.assign(app, { runsForTwoRequests });
  }

  /** `Accept-Encoding` with each letter in random case. */
  const acceptEncoding = fc
    .array(fc.boolean(), { minLength: 15, maxLength: 15 })
    .map((upper) => [...'accept-encoding'].map((c, i) => (upper[i] ? c.toUpperCase() : c)).join(''));
  /** Any other field name (an HTTP token), or `*`. */
  const otherField = fc.oneof(
    fc.constant('*'),
    fc.constantFrom('Origin', 'Cookie', 'Authorization', 'Accept-Language', 'Accept', 'User-Agent', 'accept-encodings'),
    fc.stringMatching(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,12}$/).filter((name) => name.toLowerCase() !== 'accept-encoding')
  );
  /** Joins list members the way senders do: commas with optional whitespace around them. */
  const varyList = (members: fc.Arbitrary<string[]>) =>
    fc
      .tuple(members, fc.array(fc.constantFrom(',', ', ', ' , ', ',\t'), { minLength: 8, maxLength: 8 }))
      .map(([names, separators]) => names.map((name, i) => (i === 0 ? name : `${separators[i % 8]}${name}`)).join(''));

  // @behaviour CACHE-040
  test('any Vary list naming * or a header other than Accept-Encoding is not stored', async () => {
    await using app = await echoVaryApp();

    await fc.assert(
      fc.asyncProperty(
        varyList(
          fc
            .tuple(fc.array(acceptEncoding, { maxLength: 2 }), fc.array(otherField, { minLength: 1, maxLength: 3 }))
            .chain(([encodings, others]) =>
              fc.shuffledSubarray([...encodings, ...others], {
                minLength: encodings.length + others.length,
              })
            )
        ),
        async (vary) => {
          expect(await app.runsForTwoRequests(vary)).toBe(2);
        }
      ),
      { numRuns }
    );
  });

  // @behaviour CACHE-041
  test('a Vary list naming only Accept-Encoding, in any case or spacing, is cached', async () => {
    await using app = await echoVaryApp();

    await fc.assert(
      fc.asyncProperty(varyList(fc.array(acceptEncoding, { minLength: 1, maxLength: 3 })), async (vary) => {
        expect(await app.runsForTwoRequests(vary)).toBe(1);
      }),
      { numRuns }
    );
  });

  // @behaviour CACHE-041
  test('the Vary: Origin that CORS adds does not stop caching, and each origin gets its own CORS headers', async () => {
    let runs = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/catalog', expose: true, cache: 60 }, () => {
          runs += 1;
          return { items: [] };
        }),
      ],
      config: { cors: { origin: ['https://a.example', 'https://b.example'] } },
    });

    for (const origin of ['https://a.example', 'https://b.example', 'https://a.example']) {
      const response = await app.fetch('/catalog', { headers: { origin } });
      expect(response.status).toBe(200);
      expect(response.headers.get('access-control-allow-origin')).toBe(origin);
      expect(response.headers.get('vary')).toContain('Origin');
    }
    expect(runs).toBe(1);
  });

  // @behaviour CACHE-041
  test('a route keyed on Accept-Language that sets Vary in after middleware is cached per language', async () => {
    let runs = 0;
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/greeting',
            expose: true,
            cache: { ttl: 60, key: (ctx) => ctx.request.headers.get('accept-language') ?? '-' },
          },
          (ctx) => {
            runs += 1;
            return { greeting: ctx.request.headers.get('accept-language') === 'fr' ? 'bonjour' : 'hello' };
          }
        ),
      ],
      config: {
        after: [
          (response) => {
            response.headers.set('vary', 'Accept-Language');
            return response;
          },
        ],
      },
    });

    for (const [language, greeting] of [
      ['fr', 'bonjour'],
      ['en', 'hello'],
      ['fr', 'bonjour'],
      ['en', 'hello'],
    ]) {
      const response = await app.fetch('/greeting', { headers: { 'accept-language': language! } });
      expect(response.headers.get('vary')).toBe('Accept-Language');
      expect(await response.json()).toEqual({ greeting });
    }
    expect(runs).toBe(2); // one entry per language
  });
});

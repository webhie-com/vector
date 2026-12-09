// How user identity combines with each kind of route cache key (docs/routing.md, "Cache key
// composition" and "Identity and `shared`"), through a real server on both routers. Every request in
// a test goes to the same URL, so only the identity can tell two entries apart.
import { describe, expect, test } from 'bun:test';
import {
  type CacheOptions,
  createResponse,
  type ProtectedHandler,
  route,
  type VectorConfigSchema,
} from '../../../src/index';
import { authenticate, routerMatrix, servedBy, startApp, type TestUser, user, users } from '../../harness';

type IdentityResolver = (authUser: unknown) => string | null | undefined;

const keyKinds: { name: string; cache: (shared?: boolean) => CacheOptions }[] = [
  { name: 'default key', cache: (shared) => ({ ttl: 60, shared }) },
  { name: "string key 'profile'", cache: (shared) => ({ ttl: 60, key: 'profile', shared }) },
  { name: "function key () => 'profile'", cache: (shared) => ({ ttl: 60, key: () => 'profile', shared }) },
];

/** `authUser.id` of a request, or `-` without one, echoed in a header so the HEAD variant sees it too. */
function whoami(ctx: { authUser?: unknown; request: Request }) {
  const id = (ctx.authUser as { id?: string } | undefined)?.id ?? '-';
  return createResponse(200, { user: id }, { headers: { 'x-user': id, 'x-served-by': servedBy(ctx.request) } });
}

for (const kind of keyKinds) {
  describe(`identity with a ${kind.name}`, () => {
    for (const variant of routerMatrix('/profile')) {
      /** A one-route app whose handler runs are counted; `send(who)` requests the route as `who`. */
      async function profileApp(options: {
        auth?: boolean;
        shared?: boolean;
        cacheIdentity?: IdentityResolver;
        authHandler?: ProtectedHandler;
      }) {
        const runs = { count: 0 };
        const app = await startApp({
          routes: [
            route(
              {
                method: 'GET',
                path: variant.route,
                expose: true,
                auth: options.auth ?? true,
                cache: kind.cache(options.shared),
              },
              (ctx) => {
                runs.count += 1;
                return whoami(ctx);
              }
            ),
          ],
          config: { auth: options.authHandler ?? authenticate, cacheIdentity: options.cacheIdentity },
        });
        const send = async (who?: TestUser) => {
          const response = await app.fetch(variant.path('me'), { method: variant.method, headers: who?.headers });
          expect(response.status).toBe(200);
          expect(response.headers.get('x-served-by')).toBe(variant.router);
          return response.headers.get('x-user');
        };
        return Object.assign(app, { runs, send });
      }

      // @behaviour CACHE-024 CACHE-030 CACHE-038
      test(`${variant.name}: each user gets their own entry`, async () => {
        await using app = await profileApp({});

        expect(await app.send(users.alice)).toBe('alice');
        expect(await app.send(users.alice)).toBe('alice');
        expect(app.runs.count).toBe(1); // the repeat came from the cache
        expect(await app.send(users.bob)).toBe('bob');
        expect(await app.send(users.bob)).toBe('bob');
        expect(app.runs.count).toBe(2);
      });

      // @behaviour CACHE-035
      test(`${variant.name}: shared: true serves every user one entry`, async () => {
        await using app = await profileApp({ shared: true });

        expect(await app.send(users.alice)).toBe('alice');
        expect(await app.send(users.bob)).toBe('alice');
        expect(app.runs.count).toBe(1);
      });

      // @behaviour CACHE-031
      test(`${variant.name}: cacheIdentity replaces the default identity`, async () => {
        // Identity is the tenant prefix of the user id, so users of one tenant share an entry.
        const tenantOf: IdentityResolver = (authUser) => (authUser as { id: string }).id.split('-')[0];
        await using app = await profileApp({ cacheIdentity: tenantOf });

        expect(await app.send(user('acme-alice'))).toBe('acme-alice');
        expect(await app.send(user('acme-bob'))).toBe('acme-alice');
        expect(app.runs.count).toBe(1);
        expect(await app.send(user('globex-carol'))).toBe('globex-carol');
        expect(app.runs.count).toBe(2);
      });

      // The typed auth user requires `id`; this payload deliberately has none.
      const noIdentityAuth = (() => ({ role: 'admin' })) as unknown as ProtectedHandler;
      for (const [label, options] of [
        ['cacheIdentity returns null', { cacheIdentity: () => null }],
        ['cacheIdentity returns undefined', { cacheIdentity: () => undefined }],
        ['authUser has no id, sub or userId', { authHandler: noIdentityAuth }],
      ] as const) {
        // @behaviour CACHE-032 CACHE-034
        test(`${variant.name}: auth route where ${label}: every request runs the handler, one warning`, async () => {
          await using app = await profileApp(options);

          await app.send(users.alice);
          await app.send(users.alice);
          await app.send(users.bob);

          expect(app.runs.count).toBe(3);
          const warnings = app.logs.filter((entry) => entry.level === 'warn' && entry.text.includes('cache bypassed'));
          expect(warnings).toHaveLength(1);
        });
      }

      // @behaviour CACHE-033
      test(`${variant.name}: a route without auth shares one anonymous entry, even if cacheIdentity returns null`, async () => {
        await using app = await profileApp({ auth: false, cacheIdentity: () => null });

        expect(await app.send()).toBe('-');
        expect(await app.send(users.alice)).toBe('-');
        expect(await app.send(users.bob)).toBe('-');
        expect(app.runs.count).toBe(1);
        expect(app.logs.filter((entry) => entry.text.includes('cache bypassed'))).toEqual([]);
      });
    }
  });
}

describe('cacheIdentity is not called for a request without an authUser', () => {
  for (const variant of routerMatrix('/profile')) {
    // @behaviour CACHE-033
    test(`${variant.name}: a public cached route whose cacheIdentity reads authUser.id serves the anonymous entry`, async () => {
      // Typed as the config option: `authUser` is the auth user or `true`, so narrowing away `true` is enough.
      const calls: unknown[] = [];
      const cacheIdentity: VectorConfigSchema['cacheIdentity'] = (authUser) => {
        calls.push(authUser);
        return authUser === true ? 'api-key' : authUser.id;
      };
      const runs = { count: 0 };
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, (ctx) => {
            runs.count += 1;
            return whoami(ctx);
          }),
        ],
        config: { auth: authenticate, cacheIdentity },
      });

      for (const who of [undefined, users.alice, undefined]) {
        const response = await app.fetch(variant.path('me'), { method: variant.method, headers: who?.headers });
        expect(response.status).toBe(200);
        expect(response.headers.get('x-user')).toBe('-');
      }
      expect(runs.count).toBe(1);
      expect(calls).toHaveLength(0);
    });
  }
});

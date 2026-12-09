// Route caching combined with auth, CORS, HEAD and both routers (docs/routing.md "Caching",
// "Identity and `shared`", docs/configuration.md `cors`), through a real server.
//
// Each feature is tested on its own elsewhere; this file checks that they still hold together, where a
// bug would only show in the combination: the cache answering before auth, a hit replaying the CORS
// headers of the request that filled it, a 401 losing its CORS headers, a HEAD hit carrying a body,
// coalesced in-flight requests of different users sharing one response.
//
// Dimensions: every `routerMatrix` variant (native :param, native HEAD, native percent-encoded, js
// trailing slash, js :param+, js wildcard) x auth on/off x CORS on/off x four cache modes (default,
// string and function key, and `shared: true`). The full product is cheap (an app starts in about a
// millisecond) and every axis can change the code path of every other one: the router decides how the
// key is built, auth decides the identity, `shared` decides whether identity is in the key, and CORS
// is applied after the cache on hits, misses and 401s alike.
import { describe, expect, test } from 'bun:test';
import { type CacheOptions, createResponse, route } from '../../../src/index';
import { authenticate, routerMatrix, servedBy, startApp, type TestUser, user, users } from '../../harness';

const ORIGIN_A = 'https://a.example';
const ORIGIN_B = 'https://b.example';
const FOREIGN_ORIGIN = 'https://evil.example';

const cacheModes: { name: string; cache: CacheOptions; shared: boolean }[] = [
  { name: 'default key', cache: { ttl: 60 }, shared: false },
  { name: "string key 'doc'", cache: { ttl: 60, key: 'doc' }, shared: false },
  { name: "function key () => 'doc'", cache: { ttl: 60, key: () => 'doc' }, shared: false },
  { name: 'shared: true', cache: { ttl: 60, shared: true }, shared: true },
];

/** The authenticated user's id, or `-` without one, in the body and a header (so HEAD sees it). */
function whoami(ctx: { authUser?: unknown; request: Request }) {
  const id = (ctx.authUser as { id?: string } | undefined)?.id ?? '-';
  return createResponse(200, { user: id }, { headers: { 'x-user': id, 'x-served-by': servedBy(ctx.request) } });
}

for (const variant of routerMatrix('/doc')) {
  for (const auth of [true, false]) {
    for (const cors of [true, false]) {
      for (const mode of cacheModes) {
        const label = `${variant.name}, ${auth ? 'auth' : 'no auth'}, ${cors ? 'CORS' : 'no CORS'}, ${mode.name}`;

        // @behaviour CACHE-001 CACHE-024 CACHE-030 CACHE-033 CACHE-035 CACHE-038 CACHE-041 AUTH-002 CORS-005 CORS-006 CORS-016 METHOD-005
        test(`${label}: no response crosses users, origins or methods`, async () => {
          let runs = 0;
          await using app = await startApp({
            routes: [
              route({ method: 'GET', path: variant.route, expose: true, auth, cache: mode.cache }, (ctx) => {
                runs += 1;
                return whoami(ctx);
              }),
            ],
            config: {
              auth: authenticate,
              cors: cors ? { origin: [ORIGIN_A, ORIGIN_B], credentials: true } : false,
            },
          });

          const send = async (who: TestUser | undefined, origin: string) => {
            const response = await app.fetch(variant.path('42'), {
              method: variant.method,
              headers: { origin, ...who?.headers },
            });
            const body = await response.text();
            if (variant.method === 'HEAD') expect(body).toBe('');
            else if (response.status === 200)
              expect(JSON.parse(body)).toEqual({ user: response.headers.get('x-user') });
            return response;
          };
          /** CORS headers for the origin of *this* request: never the one that filled the entry. */
          const expectCors = (response: Response, origin: string) => {
            const allowed = cors && origin !== FOREIGN_ORIGIN;
            expect(response.headers.get('access-control-allow-origin')).toBe(allowed ? origin : null);
            expect(response.headers.get('access-control-allow-credentials')).toBe(allowed ? 'true' : null);
            if (allowed) expect(response.headers.get('vary')).toContain('Origin');
          };
          /** A 200 made for `expected` (by the handler or from the cache), after `expectedRuns` handler runs. */
          const expectServed = (response: Response, origin: string, expected: string, expectedRuns: number) => {
            expect(response.status).toBe(200);
            expect(response.headers.get('content-type')).toBe('application/json');
            expect(response.headers.get('x-user')).toBe(expected);
            expect(response.headers.get('x-served-by')).toBe(variant.router);
            expectCors(response, origin);
            expect(runs).toBe(expectedRuns);
          };
          const identity = (who: TestUser) => (auth ? who.id : '-');
          const filler = identity(users.alice);

          expectServed(await send(users.alice, ORIGIN_A), ORIGIN_A, filler, 1);
          expectServed(await send(users.alice, ORIGIN_B), ORIGIN_B, filler, 1); // a hit, with B's CORS headers

          // Bob has his own entry, unless the entry is shared or nobody is authenticated.
          const bobsOwn = auth && !mode.shared;
          expectServed(await send(users.bob, ORIGIN_A), ORIGIN_A, bobsOwn ? 'bob' : filler, bobsOwn ? 2 : 1);
          const runsSoFar = runs;
          expectServed(await send(users.bob, ORIGIN_B), ORIGIN_B, bobsOwn ? 'bob' : filler, runsSoFar);
          expectServed(await send(users.alice, FOREIGN_ORIGIN), FOREIGN_ORIGIN, filler, runsSoFar);

          // Without credentials: auth comes before the cache, even with entries (or a shared one) in it.
          const anonymous = await send(undefined, ORIGIN_A);
          if (auth) {
            expect(anonymous.status).toBe(401);
            expectCors(anonymous, ORIGIN_A);
            expect(runs).toBe(runsSoFar);
          } else {
            expectServed(anonymous, ORIGIN_A, '-', runsSoFar);
          }
        });
      }
    }
  }
}

/**
 * Concurrent cold requests by different users: a gate in `before` holds the one handler run until every
 * request has reached the pipeline, so all of them are in flight together. Only requests with the same
 * key may share the in-flight result.
 */
describe('concurrent cold requests by different users', () => {
  const people = [users.alice, users.bob, user('carol')];

  for (const variant of routerMatrix('/doc')) {
    for (const mode of cacheModes) {
      // @behaviour CACHE-015 CACHE-030 CACHE-035 CACHE-038
      test(`${variant.name}, ${mode.name}: ${mode.shared ? 'everyone shares one run' : 'each user gets their own run'}`, async () => {
        let arrived = 0;
        let open!: () => void;
        const allArrived = new Promise<void>((resolve) => (open = resolve));
        let runs = 0;
        await using app = await startApp({
          routes: [
            route({ method: 'GET', path: variant.route, expose: true, auth: true, cache: mode.cache }, async (ctx) => {
              runs += 1;
              await allArrived;
              await new Promise<void>((resolve) => setImmediate(resolve));
              return whoami(ctx);
            }),
          ],
          config: {
            auth: authenticate,
            before: [
              () => {
                arrived += 1;
                if (arrived === people.length) open();
              },
            ],
          },
        });

        const responses = await Promise.all(
          people.map((who) => app.fetch(variant.path('42'), { method: variant.method, headers: who.headers }))
        );
        const served = responses.map((response) => response.headers.get('x-user'));
        if (mode.shared) {
          expect(new Set(served).size).toBe(1);
          expect(runs).toBe(1);
        } else {
          expect(served).toEqual(people.map((who) => who.id));
          expect(runs).toBe(people.length);
        }
        for (const response of responses) expect(response.status).toBe(200);
      });
    }
  }
});

// Property suite: route cache key inputs and identities (audit CORE-1, VEC-88/VEC-89). The spec states
// the HTTP outcome at the integration layer (CACHE-023 default keys, CACHE-024/026 string keys, CACHE-027/
// 037/038 function keys, CACHE-030/033/039 identity, CACHE-035 shared); this suite checks the key builder
// behind them over whole input classes. Two requests share an entry exactly when a model of the
// documented key parts says they should:
// - default keys: method, route path, request pathname, query pairs sorted by name (values keep their
//   order), identity;
// - string keys: method, route path, the key, path params in any order, identity; never the query;
// - function keys: method, route path, the result, identity; invalid results bypass;
// - identity: `user:` + String(id ?? sub ?? userId) for a non-empty string, finite number or bigint;
//   `anonymous` only without an authUser on a route without auth; anything else bypasses (null key).
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { buildRouteCacheKey, type RouteCacheDeps } from '../../src/core/route-cache';
import type { RouteOptions, VectorContext } from '../../src/types';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

function deps(): RouteCacheDeps {
  return {
    getCheckpointGateway: () => null,
    getCacheIdentityResolver: () => null,
    // Pre-filled so the once-per-route bypass warnings stay quiet; warnings have their own unit tests.
    identityWarningRoutes: { has: () => true, add() {} } as unknown as Set<string>,
    keyWarningRoutes: { has: () => true, add() {} } as unknown as Set<string>,
  };
}

const ctx = (authUser: unknown, routeParams: Record<string, string> = {}) =>
  ({ params: routeParams, authUser }) as unknown as VectorContext;

// Small alphabets so equal and unequal inputs both occur often; values include JSON and key-separator
// characters, so a key built by joining raw parts would collide.
const claimValue = fc.constantFrom<unknown>('1', 1, 1n, 0, 'anonymous', 'user:1', 'a"b', 'x:y', '[', 2.5, -7);
const unusableClaim = fc.constantFrom<unknown>('', Number.NaN, Number.POSITIVE_INFINITY, true, false, {}, [], null);
const authUser = fc.oneof(
  fc.constantFrom<unknown>(undefined, null),
  claimValue.map((id) => ({ id })),
  claimValue.map((sub) => ({ sub })),
  claimValue.map((userId) => ({ userId })),
  fc.tuple(claimValue, claimValue).map(([sub, userId]) => ({ id: undefined, sub, userId })),
  fc.tuple(unusableClaim, claimValue).map(([id, sub]) => ({ id, sub })),
  unusableClaim.map((id) => ({ id })),
  fc.constantFrom<unknown>({}, { email: 'a@b.c' }, 'alice', 7, true)
);

/** The documented identity part, or `null` for a bypass. */
function modelIdentity(user: unknown, auth: boolean): string | null {
  const claims = typeof user === 'object' && user !== null ? (user as Record<string, unknown>) : undefined;
  const raw = claims ? (claims.id ?? claims.sub ?? claims.userId) : undefined;
  const usable =
    (typeof raw === 'string' && raw.length > 0) ||
    (typeof raw === 'number' && Number.isFinite(raw)) ||
    typeof raw === 'bigint';
  if (usable) return `user:${String(raw)}`;
  if (auth || (user !== null && user !== undefined)) return null;
  return 'anonymous';
}

const segment = fc.constantFrom('a', 'b', 'x:y', '%20', 'é', '"q"');
const pathname = fc.array(segment, { minLength: 1, maxLength: 3 }).map((segments) => `/${segments.join('/')}`);
const queryPairs = fc.array(
  fc.tuple(fc.constantFrom('a', 'b', 'A', 'é', 'a b'), fc.constantFrom('1', '2', '', 'x&y', '=')),
  { maxLength: 4 }
);

/** Query pairs as the spec compares them: sorted by name, values of one name in their original order. */
function canonicalQuery(pairs: [string, string][]): [string, string][] {
  return [...pairs].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

const route = (overrides: Partial<RouteOptions> = {}): RouteOptions =>
  ({ method: 'GET', path: '/r/:id', cache: 60, ...overrides }) as RouteOptions;

describe('route cache keys (property)', () => {
  // @behaviour CACHE-023 CACHE-030 CACHE-033 CACHE-039
  it('default keys: two requests share an entry exactly when path, sorted query and identity match', () => {
    const request = fc.record({
      path: pathname,
      query: queryPairs,
      user: authUser,
    });
    // The second request is the first one, the first with another user or its query pairs rotated, or
    // an unrelated one, so both "same entry" and "separate entries" come up in most runs.
    const pair = fc
      .tuple(request, fc.constantFrom('same', 'user', 'query order', 'unrelated'), request, fc.nat())
      .map(([one, change, other, turn]): [typeof one, typeof one] => {
        if (change === 'same') return [one, { ...one }];
        if (change === 'user') return [one, { ...one, user: other.user }];
        if (change === 'query order') {
          const at = one.query.length === 0 ? 0 : turn % one.query.length;
          return [one, { ...one, query: [...one.query.slice(at), ...one.query.slice(0, at)] }];
        }
        return [one, other];
      });
    fc.assert(
      fc.property(pair, fc.boolean(), ([one, two], auth) => {
        const keyOf = (r: typeof one) => {
          const search = new URLSearchParams(r.query).toString();
          return buildRouteCacheKey(
            route({ auth }),
            ctx(r.user),
            new Request(`http://localhost${r.path}${search ? `?${search}` : ''}`),
            deps()
          );
        };
        const modelOf = (r: typeof one) => {
          const identity = modelIdentity(r.user, auth);
          if (identity === null) return null;
          return JSON.stringify([new URL(`http://localhost${r.path}`).pathname, canonicalQuery(r.query), identity]);
        };

        const [keyOne, keyTwo] = [keyOf(one), keyOf(two)];
        expect(keyOne === null).toBe(modelOf(one) === null);
        expect(keyTwo === null).toBe(modelOf(two) === null);
        if (keyOne !== null && keyTwo !== null) {
          expect({ one, two, shared: keyOne === keyTwo }).toEqual({ one, two, shared: modelOf(one) === modelOf(two) });
        }
      }),
      params
    );
  });

  // Identity precedence over `{ id?, sub?, userId? }`: each claim absent or holding one of a fixed set of
  // states, every combination (11 ** 3), then a random tail. A user's key must be the key of a user with
  // only the winning claim (the first of id, sub, userId that is not missing or null), or a bypass when
  // that claim is unusable, and never the key of a user with only a losing claim.
  const ABSENT = Symbol('absent');
  const isUsable = (value: unknown) =>
    (typeof value === 'string' && value.length > 0) ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'bigint';
  const claimRequest = new Request('http://localhost/r/1');
  const keyOfUser = (user: unknown) => buildRouteCacheKey(route(), ctx(user), claimRequest, deps());

  function expectClaimPrecedence(id: unknown, sub: unknown, userId: unknown): void {
    const user = Object.fromEntries(
      Object.entries({ id, sub, userId }).filter(([, value]) => value !== ABSENT)
    ) as Record<string, unknown>;
    const claims = [user.id, user.sub, user.userId];
    const winner = claims.find((claim) => claim !== undefined && claim !== null);
    const key = keyOfUser(user);
    expect({ user, bypass: key === null }).toEqual({ user, bypass: !isUsable(winner) });
    if (!isUsable(winner)) return;
    expect({ user, sameAsWinner: key === keyOfUser({ id: winner }) }).toEqual({ user, sameAsWinner: true });
    for (const loser of claims) {
      if (!isUsable(loser) || String(loser) === String(winner)) continue;
      expect({ user, loser, sameAsLoser: key === keyOfUser({ id: loser }) }).toEqual({
        user,
        loser,
        sameAsLoser: false,
      });
    }
  }

  // @behaviour CACHE-030 CACHE-033 CACHE-039
  it('identity: id, else sub, else userId, for every combination of absent, missing, unusable and usable claims', () => {
    // Usable values differ per claim, so the winner is always identifiable; 0 is usable but falsy.
    const states = (claim: number): unknown[] => [
      ABSENT,
      undefined,
      null,
      '',
      Number.NaN,
      false,
      {},
      0,
      `claim-${claim}`,
      claim * 11,
      BigInt(claim * 100),
    ];
    let combinations = 0;
    for (const id of states(1)) {
      for (const sub of states(2)) {
        for (const userId of states(3)) {
          expectClaimPrecedence(id, sub, userId);
          combinations += 1;
        }
      }
    }
    expect(combinations).toBe(11 ** 3);
  });

  // @behaviour CACHE-030 CACHE-033 CACHE-039
  it('identity: id, else sub, else userId, for random claim values', () => {
    const claim = fc.oneof(
      fc.constant<unknown>(ABSENT),
      fc.constantFrom<unknown>(undefined, null),
      claimValue,
      unusableClaim,
      fc.string(),
      fc.integer(),
      fc.bigInt(),
      fc.double()
    );
    fc.assert(fc.property(claim, claim, claim, expectClaimPrecedence), params);
  });

  // @behaviour CACHE-023
  it('a query that only reorders different names keeps the key; reordering values of one name does not', () => {
    fc.assert(
      fc.property(queryPairs, fc.boolean(), (pairs, swap) => {
        const shuffled = swap ? [...pairs].reverse() : pairs;
        const keyFor = (list: [string, string][]) =>
          buildRouteCacheKey(
            route(),
            ctx(undefined),
            new Request(`http://localhost/r/1?${new URLSearchParams(list)}`),
            deps()
          );
        expect(keyFor(pairs) === keyFor(shuffled)).toBe(
          JSON.stringify(canonicalQuery(pairs)) === JSON.stringify(canonicalQuery(shuffled))
        );
      }),
      params
    );
  });

  // @behaviour CACHE-024 CACHE-026
  it('string keys ignore the query, accept params in any order, and stay apart per route path and param values', () => {
    const paramValues = fc.record({ id: fc.constantFrom('1', '2', 'a:b'), slug: fc.constantFrom('x', 'y', '"') });
    fc.assert(
      fc.property(
        fc.tuple(fc.constantFrom('/a/:id/:slug', '/b/:id/:slug'), paramValues, queryPairs, claimValue),
        fc.tuple(fc.constantFrom('/a/:id/:slug', '/b/:id/:slug'), paramValues, queryPairs, claimValue),
        ([pathOne, paramsOne, queryOne, idOne], [pathTwo, paramsTwo, queryTwo, idTwo]) => {
          const keyOf = (
            path: string,
            values: Record<string, string>,
            query: [string, string][],
            id: unknown,
            reverse: boolean
          ) => {
            const entries = Object.entries(values);
            const routeParams = Object.fromEntries(reverse ? entries.reverse() : entries);
            return buildRouteCacheKey(
              route({ path, cache: { ttl: 60, key: 'shared-name' } }),
              ctx({ id }, routeParams),
              new Request(`http://localhost/x?${new URLSearchParams(query)}`),
              deps()
            );
          };
          const one = keyOf(pathOne, paramsOne, queryOne, idOne, false);
          expect(one).not.toBeNull();
          // Param insertion order and the query never matter.
          expect(keyOf(pathOne, paramsOne, queryTwo, idOne, true)).toBe(one);
          const sameEntry =
            pathOne === pathTwo &&
            paramsOne.id === paramsTwo.id &&
            paramsOne.slug === paramsTwo.slug &&
            String(idOne) === String(idTwo);
          expect(keyOf(pathTwo, paramsTwo, queryTwo, idTwo, false) === one).toBe(sameEntry);
        }
      ),
      params
    );
  });

  // @behaviour CACHE-027 CACHE-037 CACHE-038
  it('function keys: a non-empty string or finite number keys the entry with the identity; anything else bypasses', () => {
    const validResult = fc.oneof(
      fc.string({ minLength: 1, maxLength: 8 }),
      fc.integer(),
      fc.double({ noNaN: true, noDefaultInfinity: true })
    );
    const invalidResult = fc.constantFrom<unknown>(
      undefined,
      null,
      '',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      true,
      {},
      ['k'],
      Promise.resolve('k'),
      10n
    );
    fc.assert(
      fc.property(
        fc.oneof(validResult, invalidResult),
        validResult,
        claimValue,
        claimValue,
        (result, other, idOne, idTwo) => {
          const keyOf = (value: unknown, id: unknown, path = '/fn') =>
            buildRouteCacheKey(
              route({ method: 'POST', path, cache: { ttl: 60, key: () => value as string } }),
              ctx({ id }),
              new Request('http://localhost/fn', { method: 'POST' }),
              deps()
            );
          const valid =
            (typeof result === 'string' && result.length > 0) ||
            (typeof result === 'number' && Number.isFinite(result));
          const key = keyOf(result, idOne);
          expect(key === null).toBe(!valid);
          if (key === null) return;
          // Another route returning the same function key never shares the entry.
          expect(keyOf(result, idOne, '/other')).not.toBe(key);
          expect(keyOf(other, idTwo) === key).toBe(other === result && String(idOne) === String(idTwo));
        }
      ),
      params
    );
  });

  // @behaviour CACHE-035
  it('shared: true drops the identity, so every authUser (even one without an identity) gets the same key', () => {
    fc.assert(
      fc.property(authUser, authUser, fc.boolean(), (one, two, auth) => {
        const keyOf = (user: unknown) =>
          buildRouteCacheKey(
            route({ auth, cache: { ttl: 60, shared: true } }),
            ctx(user),
            new Request('http://localhost/r/1?a=1'),
            deps()
          );
        const key = keyOf(one);
        expect(key).not.toBeNull();
        expect(keyOf(two)).toBe(key);
      }),
      params
    );
  });

  // @behaviour CACHE-005
  it('methods: only GET and HEAD are cached without a function key, and HEAD shares the GET entry', () => {
    const method = fc.constantFrom('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS');
    fc.assert(
      fc.property(method, pathname, (requestMethod, path) => {
        const keyOf = (m: string) =>
          buildRouteCacheKey(route(), ctx(undefined), new Request(`http://localhost${path}`, { method: m }), deps());
        const key = keyOf(requestMethod);
        if (requestMethod === 'GET' || requestMethod === 'HEAD') {
          expect(key).toBe(keyOf('GET'));
          expect(key).not.toBeNull();
        } else {
          expect(key).toBeNull();
        }
      }),
      params
    );
  });
});

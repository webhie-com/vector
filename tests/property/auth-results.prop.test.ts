// Property suite: what an `auth` handler returns or throws (VEC-91, audit CORE-2). The spec states the
// HTTP outcome at the integration layer (AUTH-002, AUTH-007, AUTH-008: a falsy result or a throw is a
// 401); this suite checks the whole input class at the AuthManager that decides it:
// - every falsy result, returned or resolved, denies and never sets `ctx.authUser`;
// - every truthy result, whatever its type, is the user, identical to what the handler returned;
// - a throw is rethrown untouched when it is a Response or a VectorError, and otherwise becomes an
//   Error, never a resolved user.
import { describe, expect, it, test } from 'bun:test';
import * as fc from 'fast-check';
import { AuthManager } from '../../src/auth/protected';
import { AuthenticationError, isVectorError, ServerError, VectorError } from '../../src/errors';
import type { VectorContext } from '../../src/types';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

const FALSY = [false, 0, -0, 0n, '', Number.NaN, null, undefined] as const;

const falsy = fc.constantFrom(...FALSY);

function isStringable(value: unknown): boolean {
  try {
    String(value);
    return true;
  } catch {
    return false;
  }
}

/** Any truthy value: objects of every shape (null prototypes, arrays, maps, typed arrays) and primitives. */
const truthy = fc.oneof(
  fc
    .anything({
      withBigInt: true,
      withBoxedValues: true,
      withDate: true,
      withMap: true,
      withNullPrototype: true,
      withObjectString: true,
      withSet: true,
      withTypedArray: true,
      withSparseArray: true,
    })
    .filter((value) => Boolean(value)),
  fc.constantFrom<unknown>(true, -1, Number.POSITIVE_INFINITY, ' ', Symbol('user'), () => 'user', new Error('as user'))
);

/** A handler result delivered synchronously, as a resolved Promise, or after a macrotask. */
const delivery = fc.constantFrom('sync', 'promise', 'deferred');

function deliver<T>(value: T, how: string): T | Promise<T> {
  if (how === 'sync') return value;
  if (how === 'promise') return Promise.resolve(value);
  return new Promise((resolve) => setTimeout(() => resolve(value), 0));
}

function context(): VectorContext {
  return { request: new Request('http://localhost/private') } as VectorContext;
}

function managerReturning(result: () => unknown): AuthManager {
  const auth = new AuthManager();
  auth.setProtectedHandler((() => result()) as never);
  return auth;
}

describe('auth handler results (property)', () => {
  // @behaviour AUTH-007 AUTH-008
  it('denies every falsy result and leaves ctx.authUser unset', async () => {
    await fc.assert(
      fc.asyncProperty(falsy, delivery, async (value, how) => {
        const ctx = context();
        const auth = managerReturning(() => deliver(value, how));

        await expect(auth.authenticate(ctx)).rejects.toThrow('Authentication failed: no user returned');
        expect('authUser' in ctx).toBe(false);
      }),
      params
    );
  });

  // @behaviour CTX-013
  it('accepts every truthy result as the user, unchanged, and sets it on ctx.authUser', async () => {
    await fc.assert(
      fc.asyncProperty(truthy, delivery, async (value, how) => {
        const ctx = context();
        const auth = managerReturning(() => deliver(value, how));

        const user = await auth.authenticate(ctx);

        expect(user).toBe(value as never);
        expect(ctx.authUser).toBe(value as never);
      }),
      params
    );
  });

  // @behaviour ERR-002 ERR-005 ERR-008
  it('rethrows a thrown Response or VectorError (including a foreign-bundle one) untouched', async () => {
    const foreign = Object.assign(new Error('from another copy'), {
      statusCode: 403,
      code: 'FORBIDDEN',
      [Symbol.for('vector-framework.error')]: true,
    });
    const thrown = fc.constantFrom<unknown>(
      new Response('nope', { status: 401 }),
      new Response(null, { status: 302, headers: { location: '/login' } }),
      new AuthenticationError('expired token'),
      new ServerError('auth backend down'),
      new VectorError('custom', 'CUSTOM', 418),
      foreign
    );
    await fc.assert(
      fc.asyncProperty(thrown, fc.boolean(), async (error, rejectAsync) => {
        const ctx = context();
        const auth = managerReturning(() => {
          if (rejectAsync) return Promise.reject(error);
          throw error;
        });

        const caught = await auth.authenticate(ctx).catch((reason: unknown) => reason);

        expect(caught).toBe(error);
        expect('authUser' in ctx).toBe(false);
      }),
      params
    );
  });

  // @behaviour AUTH-002
  it('turns any other thrown value into an Error and never resolves a user', async () => {
    const thrown = fc.oneof(
      fc.string().map((message) => new Error(message)),
      fc.string().map((message) => new TypeError(message)),
      fc.oneof(fc.string(), fc.integer(), fc.double(), fc.boolean(), fc.constant(null), fc.constant(undefined)),
      // Values String() cannot convert (null-prototype objects, a non-callable toString) are the
      // known bug below.
      fc.anything({ withMap: true, withSet: true, withDate: true }).filter(isStringable)
    );
    await fc.assert(
      fc.asyncProperty(thrown, fc.boolean(), async (error, rejectAsync) => {
        const ctx = context();
        const auth = managerReturning(() => {
          if (rejectAsync) return Promise.reject(error);
          throw error;
        });

        const caught = await auth.authenticate(ctx).then(
          () => 'resolved',
          (reason: unknown) => reason
        );

        // A plain Error, neither a Response nor a VectorError, is what the pipeline answers with 401.
        expect(caught).toBeInstanceOf(Error);
        expect(caught instanceof Response || isVectorError(caught)).toBe(false);
        expect('authUser' in ctx).toBe(false);
      }),
      params
    );
  });

  // New bug (found by review of this suite, to be ticketed): the message is built with String(error),
  // which throws for a value without a usable toString, so the handler's TypeError ("No default value",
  // "Cannot convert object to primitive value") escapes instead of an "Authentication failed" Error.
  // @behaviour AUTH-002 AUTH-003
  test.failing('a thrown value String() cannot convert still becomes an "Authentication failed" Error', async () => {
    const unconvertible: unknown[] = [Object.create(null), { toString: null, valueOf: null }];
    for (const error of unconvertible) {
      const caught = await managerReturning(() => Promise.reject(error))
        .authenticate(context())
        .catch((reason: unknown) => reason);
      expect((caught as Error).message).toStartWith('Authentication failed: ');
    }
  });

  it('rejects a context without a request before calling the handler', async () => {
    const badContext = fc.oneof(
      fc.constantFrom<unknown>(null, undefined, 0, '', 'ctx', true),
      fc.record({ request: fc.constantFrom<unknown>(undefined, null, 0, '', false) })
    );
    await fc.assert(
      fc.asyncProperty(badContext, async (ctx) => {
        let calls = 0;
        const auth = managerReturning(() => {
          calls += 1;
          return { id: 'u1' };
        });

        await expect(auth.authenticate(ctx as VectorContext)).rejects.toThrow(
          'Authentication context is invalid: missing request'
        );
        expect(calls).toBe(0);
      }),
      params
    );
  });
});

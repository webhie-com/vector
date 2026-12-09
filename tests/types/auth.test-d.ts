// Type-only assertions for the auth handler contract (VEC-135): compiled by `tsc -p tsconfig.test.json`
// via `bun run typecheck`, never executed. Runtime contract (docs/routing.md "Authentication"): a truthy
// result authenticates and becomes `ctx.authUser`, a falsy one answers 401. The types accept the auth
// user, a boolean, `null` and `undefined`, so `ctx.authUser` is the auth user or `true`.
import { expectTypeOf } from 'expect-type';
import type { GraphQLRouteContext } from '../../src/graphql/index';
import { APIError, AuthKind, route } from '../../src/index';
import type {
  DefaultAuthUser,
  ProtectedHandler,
  VectorConfigSchema,
  VectorContext,
  VectorTypes,
} from '../../src/types';

declare const API_KEY: string;

interface MyUser {
  id: string;
  tenant: string;
}

interface AppTypes extends VectorTypes {
  auth: MyUser;
}

// With the default types the handler may return the auth user, a boolean, null or undefined, sync or async
// @behaviour TYPES-018
{
  expectTypeOf<ReturnType<ProtectedHandler>>().toEqualTypeOf<
    DefaultAuthUser | boolean | null | undefined | Promise<DefaultAuthUser | boolean | null | undefined>
  >();

  const accepted: ProtectedHandler[] = [
    () => ({ id: 'u1' }),
    () => ({ id: 'u1', email: 'a@example.com', role: 'admin', permissions: ['read'] }),
    () => true,
    () => false,
    () => null,
    () => undefined,
    (ctx) => ctx.request.headers.has('authorization'),
    (ctx) => (ctx.request.headers.has('authorization') ? { id: 'u1' } : null),
    async () => ({ id: 'u1' }),
    async () => true,
    async () => false,
    async () => null,
    async () => undefined,
    async (ctx) => ctx.request.headers.has('authorization'),
  ];
  void accepted;
}

// Other shapes are type errors, though a non-empty string or non-zero number authenticates at runtime
// @behaviour TYPES-018
{
  // @ts-expect-error: a string is not an auth result
  const text: ProtectedHandler = () => 'alice';
  // @ts-expect-error: nor is a number
  const count: ProtectedHandler = () => 1;
  // @ts-expect-error: the default auth user needs `id`
  const noId: ProtectedHandler = () => ({ email: 'a@example.com' });
  // @ts-expect-error: the same holds for an async handler
  const asyncText: ProtectedHandler = async () => 'alice';
  void [text, count, noId, asyncText];
}

// A custom auth user: the handler may return it, a boolean, null or undefined, and nothing else
// @behaviour TYPES-001
{
  const accepted: ProtectedHandler<AppTypes>[] = [
    () => ({ id: 'u1', tenant: 't1' }),
    () => true,
    async () => false,
    () => null,
    async () => undefined,
  ];
  void accepted;

  // @ts-expect-error: `tenant` is missing
  const missingField: ProtectedHandler<AppTypes> = () => ({ id: 'u1' });
  // @ts-expect-error: a string is not an auth result
  const text: ProtectedHandler<AppTypes> = async () => 'u1';
  void [missingField, text];
}

// ctx.authUser is the auth user or `true`, never just the user: a field read needs `true` narrowed away
// @behaviour TYPES-019
{
  route({ method: 'GET', path: '/me', auth: true }, (ctx) => {
    expectTypeOf(ctx.authUser).toEqualTypeOf<DefaultAuthUser | true | undefined>();
    // @ts-expect-error: `true` has no `id`
    void ctx.authUser?.id;

    if (ctx.authUser === true) {
      expectTypeOf(ctx.authUser).toEqualTypeOf<true>();
      return { id: null };
    }
    expectTypeOf(ctx.authUser).toEqualTypeOf<DefaultAuthUser | undefined>();
    return { id: ctx.authUser?.id };
  });

  route<AppTypes>({ method: 'GET', path: '/tenant', auth: AuthKind.HttpBearer }, (ctx) => {
    expectTypeOf(ctx.authUser).toEqualTypeOf<MyUser | true | undefined>();
    if (typeof ctx.authUser === 'object') {
      expectTypeOf(ctx.authUser).toEqualTypeOf<MyUser>();
      return { tenant: ctx.authUser.tenant };
    }
    return { tenant: null };
  });

  // `cacheIdentity` receives ctx.authUser, so it gets `true` too. It is never called without an
  // authUser (a request without one uses the `anonymous` entry), so `undefined` is not in its type.
  const config: VectorConfigSchema<AppTypes> = {
    cacheIdentity: (authUser) => {
      expectTypeOf(authUser).toEqualTypeOf<MyUser | true>();
      return authUser === true ? null : authUser.id;
    },
  };
  void config;
  expectTypeOf<Parameters<NonNullable<VectorConfigSchema['cacheIdentity']>>[0]>().toEqualTypeOf<
    DefaultAuthUser | true
  >();
  const publicCacheConfig: VectorConfigSchema = {
    cacheIdentity: (authUser) => (authUser === true ? 'api-key' : authUser.id),
  };
  void publicCacheConfig;

  // `graphql({ auth: true })` callbacks: `authUser` is required but still includes `true`, and the
  // context is still a `VectorContext`.
  type GraphQLAuthedContext = GraphQLRouteContext<AppTypes, true>;
  expectTypeOf<GraphQLAuthedContext['authUser']>().toEqualTypeOf<MyUser | true>();
  expectTypeOf<GraphQLAuthedContext['metadata']>().toEqualTypeOf<VectorContext<AppTypes>['metadata']>();
  expectTypeOf<GraphQLAuthedContext>().toExtend<VectorContext<AppTypes>>();

  // An auth type that is not an object still gets `true` added.
  route<{ auth: string }>({ method: 'GET', path: '/token', auth: true }, (ctx) => {
    expectTypeOf(ctx.authUser).toEqualTypeOf<string | true | undefined>();
    return { ok: true };
  });
}

// The documented auth examples that docs:check does not compile, with the default types
// @behaviour TYPES-018
{
  // docs/routing.md "Authentication" (inline code): an API key check.
  const config: VectorConfigSchema = {
    auth: (ctx) => ctx.request.headers.get('x-api-key') === API_KEY,
  };
  void config;
}

// docs/typescript.md "Typed Routes" (`@doc-skip` there: it imports AppTypes from the app's config)
// @behaviour TYPES-019
{
  interface DocsUser {
    id: string;
    email: string;
    role: 'admin' | 'user';
  }

  interface DocsAppTypes extends VectorTypes {
    auth: DocsUser;
  }

  route<DocsAppTypes>({ method: 'GET', path: '/admin', auth: AuthKind.HttpBearer }, async (ctx) => {
    const user = ctx.authUser;
    if (user === true || user?.role !== 'admin') {
      throw APIError.forbidden('Admin access required');
    }

    return { user: user.email };
  });
}

// Type-only assertions (VEC-44): compiled by `tsc -p tsconfig.test.json` via `bun run typecheck`,
// never executed (`bun test` does not match the `.test-d.ts` suffix).
import { expectTypeOf } from 'expect-type';
import type { VectorRequestContext } from '../../src/core/context';
import type { RouteDefinition as HttpRouteDefinition, route } from '../../src/http';
import type { DefaultVectorTypes, GetStateType, VectorContext, VectorRequest, VectorTypes } from '../../src/types';

type Expect<T extends true> = T;
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// 1. `ctx.state` via a custom `VectorTypes` override.
// @behaviour TYPES-003
interface AppTypes extends VectorTypes {
  auth: { id: string; role: string };
  state: { requestId: string; tenant?: number };
}

type CustomState = VectorContext<AppTypes>['state'];
export type _stateUsesCustomVectorTypes = Expect<Equals<CustomState, { requestId: string; tenant?: number }>>;

// Default `VectorTypes.state?: any` slot: absent override falls back to `Record<string, unknown>`.
export type _stateDefaultsToUnknownRecord = Expect<Equals<GetStateType<DefaultVectorTypes>, Record<string, unknown>>>;

// `ctx.state` is always present on the context (initialized `{}` per request at runtime).
type IsOptionalKey<T, K extends keyof T> = {} extends Pick<T, K> ? true : false;
export type _stateIsRequiredOnContext = Expect<
  IsOptionalKey<VectorContext<AppTypes>, 'state'> extends false ? true : false
>;

// 2. The `route()` return type is assignable to the package-root `RouteDefinition`.
type RouteReturn = ReturnType<typeof route>;
export type _routeReturnAssignsToRouteDefinition = Expect<RouteReturn extends HttpRouteDefinition ? true : false>;
export type _exportedRouteDefinitionHasEntry = Expect<
  IsOptionalKey<HttpRouteDefinition, 'entry'> extends false ? true : false
>;

// 3. VEC-71 (un-skipped from VEC-44): `VectorContext` and `VectorRequestContext` have no
//    `[key: string]: any` index signature, so arbitrary reads/writes fail type-checking while
//    `ctx.state` remains strongly typed.
// @behaviour TYPES-020
export const _strictContextShape = (
  ctx: VectorContext,
  appCtx: VectorContext<AppTypes>,
  reqCtx: VectorRequestContext
) => {
  // @ts-expect-error 'parmas' is not a property of VectorContext
  const typo = ctx.parmas;
  // @ts-expect-error 'custom' is not a property of VectorContext
  ctx.custom = 'ok';

  // @ts-expect-error 'parmas' is not a property of VectorContext<AppTypes>
  const appTypo = appCtx.parmas;
  // @ts-expect-error 'custom' is not a property of VectorContext<AppTypes>
  appCtx.custom = 'ok';

  // @ts-expect-error 'parmas' is not a property of VectorRequestContext
  const reqTypo = reqCtx.parmas;
  // @ts-expect-error 'custom' is not a property of VectorRequestContext
  reqCtx.custom = 'ok';

  // `ctx.state` remains the typed bag for middleware-attached per-request data.
  ctx.state.custom = 'ok';
  appCtx.state.requestId = 'req-1';
  appCtx.state.tenant = 42;
  // @ts-expect-error 'unknownKey' is not a property of AppTypes['state']
  appCtx.state.unknownKey = 'nope';

  return { typo, appTypo, reqTypo };
};

// --- VEC-41: `validatedInput` required/optional inference (expect-type) ---

type InferredInput = { body: { id: string }; params: { eventId: string } };

// ctx.validatedInput is REQUIRED when the route declares schema.input
// @behaviour TYPES-007
{
  type CtxWithSchema = VectorContext<DefaultVectorTypes, InferredInput>;

  expectTypeOf<CtxWithSchema['validatedInput']>().toEqualTypeOf<InferredInput>();
  expectTypeOf<CtxWithSchema['validatedInput']['body']>().toEqualTypeOf<{ id: string }>();
  expectTypeOf<CtxWithSchema['validatedInput']['params']>().toEqualTypeOf<{ eventId: string }>();

  type FullInput = {
    body: { name: string };
    params: { id: number };
    query: { page: number; tags: string[] };
    cookies: { session: string };
  };
  type CtxWithFullSchema = VectorContext<DefaultVectorTypes, FullInput>;
  expectTypeOf<CtxWithFullSchema['validatedInput']['query']>().toEqualTypeOf<{ page: number; tags: string[] }>();
  expectTypeOf<CtxWithFullSchema['validatedInput']['cookies']>().toEqualTypeOf<{ session: string }>();
  // The schema output type replaces the raw string types: params.id is a number here.
  expectTypeOf<CtxWithFullSchema['validatedInput']['params']['id']>().toEqualTypeOf<number>();
  expectTypeOf<{} extends Pick<CtxWithSchema, 'validatedInput'> ? true : false>().toEqualTypeOf<false>();
}

// ctx.validatedInput is OPTIONAL when no schema is declared
// @behaviour TYPES-009
{
  type CtxWithoutSchema = VectorContext<DefaultVectorTypes>;

  expectTypeOf<CtxWithoutSchema['validatedInput']>().toEqualTypeOf<unknown>();
  expectTypeOf<{} extends Pick<CtxWithoutSchema, 'validatedInput'> ? true : false>().toEqualTypeOf<true>();
}

// ctx fields: params, query, cookies, content, authUser and metadata
// @behaviour TYPES-008
{
  type Ctx = VectorContext<DefaultVectorTypes, InferredInput>;

  expectTypeOf<Ctx['params']>().toEqualTypeOf<Record<string, string>>();
  expectTypeOf<Ctx['query']>().toEqualTypeOf<Record<string, string | string[]>>();
  expectTypeOf<Ctx['cookies']>().toEqualTypeOf<Record<string, string>>();
  expectTypeOf<Ctx['content']>().toEqualTypeOf<unknown>();
  expectTypeOf<Ctx['authUser']>().toEqualTypeOf<DefaultVectorTypes['auth'] | true | undefined>();
  expectTypeOf<Ctx['metadata']>().toEqualTypeOf<DefaultVectorTypes['metadata']>();
}

// The default authUser type
// @behaviour TYPES-012
{
  expectTypeOf<VectorContext['authUser']>().toEqualTypeOf<
    { id: string; email?: string; role?: string; permissions?: string[]; [key: string]: any } | true | undefined
  >();
}

// authUser, state and metadata live on the context, not on the request
// @behaviour TYPES-017
export const _requestHasNoContextFields = (request: VectorRequest<AppTypes>) => [
  // @ts-expect-error: authUser is on VectorContext, not VectorRequest
  request.authUser,
  // @ts-expect-error: state is on VectorContext, not VectorRequest
  request.state,
  // @ts-expect-error: metadata is on VectorContext, not VectorRequest
  request.metadata,
];

type ValidatedInputIsOptional =
  {} extends Pick<VectorContext<DefaultVectorTypes, InferredInput>, 'validatedInput'> ? true : false;

// @ts-expect-error — with `schema.input` the input type is required, so `true` is wrong here
expectTypeOf<ValidatedInputIsOptional>().toEqualTypeOf<true>();

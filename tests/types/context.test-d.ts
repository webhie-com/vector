// Type-only assertions (VEC-44): compiled by `tsc -p tsconfig.test.json` via `bun run typecheck`,
// never executed (`bun test` does not match the `.test-d.ts` suffix).
import { expectTypeOf } from 'expect-type';
import type { RouteDefinition as HttpRouteDefinition, route } from '../../src/http';
import type { DefaultVectorTypes, GetStateType, VectorContext, VectorTypes } from '../../src/types';

type Expect<T extends true> = T;
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

// 1. `ctx.state` via a custom `VectorTypes` override.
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

// 3. Gated until 2.0 (VEC-44 decision 2: `[key: string]: any` stays on `VectorContext` in 1.x,
//    so `ctx.parmas` still compiles and a `@ts-expect-error` here would itself fail).
//    Uncomment alongside removing the index signature in 2.0:
// export const _typoFails = (ctx: VectorContext) => {
//   // @ts-expect-error 'parmas' is not a property of VectorContext
//   return ctx.parmas;
// };

// --- VEC-41: `validatedInput` required/optional inference (expect-type) ---

type InferredInput = { body: { id: string }; params: { eventId: string } };

// ctx.validatedInput is REQUIRED when the route declares schema.input
{
  type CtxWithSchema = VectorContext<DefaultVectorTypes, InferredInput>;

  expectTypeOf<CtxWithSchema['validatedInput']>().toEqualTypeOf<InferredInput>();
  expectTypeOf<{} extends Pick<CtxWithSchema, 'validatedInput'> ? true : false>().toEqualTypeOf<false>();
}

// ctx.validatedInput is OPTIONAL when no schema is declared
{
  type CtxWithoutSchema = VectorContext<DefaultVectorTypes>;

  expectTypeOf<CtxWithoutSchema['validatedInput']>().toEqualTypeOf<unknown>();
  expectTypeOf<{} extends Pick<CtxWithoutSchema, 'validatedInput'> ? true : false>().toEqualTypeOf<true>();
}

// ctx fields: params, authUser and metadata are present
{
  type Ctx = VectorContext<DefaultVectorTypes, InferredInput>;

  expectTypeOf<Ctx['params']>().toEqualTypeOf<InferredInput['params']>();
  expectTypeOf<Ctx['authUser']>().toEqualTypeOf<DefaultVectorTypes['auth'] | undefined>();
  expectTypeOf<Ctx['metadata']>().toEqualTypeOf<DefaultVectorTypes['metadata']>();
}

type ValidatedInputIsOptional = {} extends
  Pick<VectorContext<DefaultVectorTypes, InferredInput>, 'validatedInput'> ? true : false;

// @ts-expect-error — with `schema.input` the input type is required, so `true` is wrong here
expectTypeOf<ValidatedInputIsOptional>().toEqualTypeOf<true>();

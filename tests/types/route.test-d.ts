import { expectTypeOf } from 'expect-type';
import {
  type ApiOptions,
  depRoute,
  type ExtendedApiOptions,
  isRouteGroup,
  type ROUTE_GROUP_KIND,
  type RouteGroupDefinition,
  route,
  routeGroup,
} from '../../src/http';
import type {
  DefaultVectorTypes,
  RouteSchemaOutputMap,
  RouteSchemaStatusCode,
  StandardSchemaV1,
  StaticRouteInput,
  VectorContext,
  VectorTypes,
} from '../../src/types';

type UserInput = { body: { name: string }; params: { id: string }; query: { expand?: string } };
type UserOutput = { id: number; name: string };

declare const inputSchema: StandardSchemaV1<unknown, UserInput>;
declare const outputSchema: StandardSchemaV1<UserOutput, unknown>;

interface AppTypes extends VectorTypes {
  auth: { id: string; role: 'admin' | 'member' };
  metadata: { feature: string };
}

// route(): 0 type args — handler ctx.validatedInput is inferred from schema.input, metadata/cache allowed
{
  const definition = route(
    {
      method: 'get',
      path: '/users/:id',
      metadata: { scope: 'public' },
      cache: {
        ttl: 30,
        key: (ctx) => {
          expectTypeOf(ctx).toEqualTypeOf<VectorContext<DefaultVectorTypes>>();
          return ctx.params.id ?? 'all';
        },
      },
      schema: { input: inputSchema },
    },
    (ctx) => {
      expectTypeOf(ctx.validatedInput).toEqualTypeOf<UserInput>();
      return { ok: true };
    }
  );

  expectTypeOf(definition.entry.method).toEqualTypeOf<string>();
  expectTypeOf(definition.entry.path).toEqualTypeOf<string>();
  expectTypeOf(definition.options.method).toEqualTypeOf<string>();
  expectTypeOf(definition.handler).parameter(0).toEqualTypeOf<VectorContext<DefaultVectorTypes, UserInput>>();
}

// route(): without schema, validatedInput stays optional
{
  const definition = route({ method: 'GET', path: '/health' }, (ctx) => {
    expectTypeOf(ctx.validatedInput).toEqualTypeOf<unknown>();
    return null;
  });

  expectTypeOf(definition.options.path).toEqualTypeOf<string>();
}

// route(): 1 type arg — TTypes applied to metadata, cache.key, and handler
{
  const definition = route<AppTypes>(
    {
      method: 'GET',
      path: '/admin',
      metadata: { feature: 'admin' },
      cache: {
        ttl: 60,
        key: (ctx) => `${typeof ctx.authUser === 'object' ? ctx.authUser.role : 'anon'}:${ctx.metadata.feature}`,
      },
    },
    (ctx) => {
      expectTypeOf(ctx.authUser).toEqualTypeOf<AppTypes['auth'] | true | undefined>();
      expectTypeOf(ctx.metadata).toEqualTypeOf<{ feature: string }>();
      return { ok: true };
    }
  );

  expectTypeOf(definition.options).toEqualTypeOf<ExtendedApiOptions<AppTypes>>();
}

// route(): 2 type args — TTypes AND TSchemaDef both preserved
{
  const schema = { input: inputSchema, output: outputSchema };
  const definition = route<AppTypes, typeof schema>(
    {
      method: 'POST',
      path: '/users/:id',
      metadata: { feature: 'users' },
      cache: {
        ttl: 60,
        key: (ctx) => `${typeof ctx.authUser === 'object' ? ctx.authUser.role : 'anon'}:${ctx.metadata.feature}`,
      },
      schema,
    },
    (ctx) => {
      expectTypeOf(ctx.authUser).toEqualTypeOf<AppTypes['auth'] | true | undefined>();
      expectTypeOf(ctx.metadata).toEqualTypeOf<{ feature: string }>();
      expectTypeOf(ctx.validatedInput).toEqualTypeOf<UserInput>();
      return { ok: true };
    }
  );

  expectTypeOf(definition.options).toEqualTypeOf<ExtendedApiOptions<AppTypes, typeof schema>>();
  expectTypeOf(definition.handler).parameter(0).toEqualTypeOf<VectorContext<AppTypes, UserInput>>();
}

// depRoute(): 0, 1, and 2 type args preserve inference and options.deprecated
{
  const schema = { input: inputSchema, output: outputSchema };
  const definition = depRoute({ method: 'post', path: '/users', schema }, (ctx) => {
    expectTypeOf(ctx.validatedInput).toEqualTypeOf<UserInput>();
    return { ok: true };
  });

  const typed = depRoute<AppTypes, typeof schema>(
    {
      method: 'post',
      path: '/users/legacy',
      metadata: { feature: 'legacy' },
      cache: { ttl: 10, key: (ctx) => (typeof ctx.authUser === 'object' ? ctx.authUser.role : 'anon') },
      schema,
    },
    (ctx) => {
      expectTypeOf(ctx.validatedInput).toEqualTypeOf<UserInput>();
      expectTypeOf(ctx.metadata.feature).toEqualTypeOf<string>();
      return { ok: true };
    }
  );

  expectTypeOf(definition.options.deprecated).toEqualTypeOf<boolean | undefined>();
  expectTypeOf(typed.options).toEqualTypeOf<ExtendedApiOptions<AppTypes, typeof schema>>();
}

// ApiOptions is parameterized by TTypes and TSchemaDef
{
  const opts: ApiOptions<AppTypes> = {
    metadata: { feature: 'billing' },
    cache: { ttl: 60, key: (ctx) => (typeof ctx.authUser === 'object' ? ctx.authUser.id : 'anon') },
  };
  expectTypeOf(opts.metadata).toEqualTypeOf<{ feature: string } | undefined>();
}

// cache.key functions may return a string or a finite number (VEC-88), nothing else
{
  route({ method: 'GET', path: '/pages/:n', cache: { ttl: 60, key: (ctx) => Number(ctx.params.n) } }, () => ({}));
  route({ method: 'GET', path: '/pages/:n', cache: { ttl: 60, key: (ctx) => ctx.params.n ?? '' } }, () => ({}));
  // @ts-expect-error — a cache.key function must not return an object
  route({ method: 'GET', path: '/pages/:n', cache: { ttl: 60, key: () => ({ page: 1 }) } }, () => ({}));
  // @ts-expect-error — cache.key is not awaited, so it must not return a Promise
  route({ method: 'GET', path: '/pages/:n', cache: { ttl: 60, key: async () => 'k' } }, () => ({}));
}

// @ts-expect-error — `method` is required in options
route({ path: '/users' }, () => ({}));

// schema.output map keys: numeric codes, numeric strings, 1XX–5XX ranges and "default"
// @behaviour VALID-017
{
  route(
    {
      method: 'GET',
      path: '/statuses',
      schema: {
        output: {
          200: outputSchema,
          '201': outputSchema,
          '1XX': outputSchema,
          '2XX': outputSchema,
          '3XX': outputSchema,
          '4XX': outputSchema,
          '5XX': outputSchema,
          default: outputSchema,
        },
      },
    },
    () => ({ id: 1, name: 'a' })
  );
  expectTypeOf<RouteSchemaStatusCode>().toEqualTypeOf<
    number | `${number}` | '1XX' | '2XX' | '3XX' | '4XX' | '5XX' | 'default'
  >();
  // Outside the generic route() position the map type rejects other keys.
  const ranges: RouteSchemaOutputMap = { 204: outputSchema, '404': outputSchema, '5XX': outputSchema };
  // @ts-expect-error — '6XX' is not a status range
  const badRange: RouteSchemaOutputMap = { '6XX': outputSchema };
  // @ts-expect-error — 'ok' is not a status code
  const badName: RouteSchemaOutputMap = { ok: outputSchema };
  void [ranges, badRange, badName];
}

// routeGroup(): mixes plain and schema-validated routes, infers custom VectorTypes, and satisfies StaticRouteInput
{
  const schema = { input: inputSchema, output: outputSchema };
  const getDef = route({ method: 'GET', path: '/gql' }, () => ({ ok: true }));
  const postDef = route({ method: 'POST', path: '/gql', schema }, (ctx) => ({ name: ctx.validatedInput.body.name }));

  const defaultGroup = routeGroup([getDef, postDef]);
  expectTypeOf(defaultGroup).toEqualTypeOf<RouteGroupDefinition<DefaultVectorTypes>>();
  expectTypeOf(defaultGroup.kind).toEqualTypeOf<typeof ROUTE_GROUP_KIND>();
  expectTypeOf(defaultGroup).toExtend<StaticRouteInput<DefaultVectorTypes>>();

  const typedGet = route<AppTypes>(
    { method: 'GET', path: '/typed-gql', metadata: { feature: 'gql' } },
    (ctx) => ctx.authUser
  );
  const typedPost = route<AppTypes, typeof schema>(
    { method: 'POST', path: '/typed-gql', metadata: { feature: 'gql' }, schema },
    (ctx) => ({ user: ctx.authUser, name: ctx.validatedInput.body.name })
  );

  const inferredTypedGroup = routeGroup([typedGet, typedPost]);
  expectTypeOf(inferredTypedGroup).toEqualTypeOf<RouteGroupDefinition<AppTypes>>();
  expectTypeOf(inferredTypedGroup).toExtend<StaticRouteInput<AppTypes>>();

  const explicitTypedGroup = routeGroup<AppTypes>([typedGet, typedPost]);
  expectTypeOf(explicitTypedGroup).toEqualTypeOf<RouteGroupDefinition<AppTypes>>();

  // Generic helper pattern (e.g. vector-framework/graphql factory)
  const makeMultiMethod = <TTypes extends VectorTypes = DefaultVectorTypes>(
    path: string
  ): RouteGroupDefinition<TTypes> =>
    routeGroup<TTypes>([
      route<TTypes>({ method: 'GET', path }, () => ({ method: 'GET' })),
      route<TTypes>({ method: 'POST', path }, () => ({ method: 'POST' })),
    ]);

  expectTypeOf(makeMultiMethod<AppTypes>('/graphql')).toEqualTypeOf<RouteGroupDefinition<AppTypes>>();

  // isRouteGroup narrows unknown to RouteGroupDefinition
  const unknownValue: unknown = defaultGroup;
  if (isRouteGroup(unknownValue)) {
    expectTypeOf(unknownValue).toEqualTypeOf<RouteGroupDefinition<DefaultVectorTypes>>();
  }
}

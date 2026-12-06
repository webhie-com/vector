import { expectTypeOf } from 'expect-type';
import { type ApiOptions, depRoute, type ExtendedApiOptions, route } from '../../src/http';
import type { DefaultVectorTypes, StandardSchemaV1, VectorContext, VectorTypes } from '../../src/types';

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
        key: (ctx) => `${ctx.authUser?.role ?? 'anon'}:${ctx.metadata.feature}`,
      },
    },
    (ctx) => {
      expectTypeOf(ctx.authUser?.role).toEqualTypeOf<'admin' | 'member' | undefined>();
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
        key: (ctx) => `${ctx.authUser?.role ?? 'anon'}:${ctx.metadata.feature}`,
      },
      schema,
    },
    (ctx) => {
      expectTypeOf(ctx.authUser?.role).toEqualTypeOf<'admin' | 'member' | undefined>();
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
      cache: { ttl: 10, key: (ctx) => ctx.authUser?.role ?? 'anon' },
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
    cache: { ttl: 60, key: (ctx) => ctx.authUser?.id ?? 'anon' },
  };
  expectTypeOf(opts.metadata).toEqualTypeOf<{ feature: string } | undefined>();
}

// @ts-expect-error — `method` is required in options
route({ path: '/users' }, () => ({}));

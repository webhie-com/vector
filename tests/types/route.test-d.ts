import { expectTypeOf } from 'expect-type';
import { depRoute, route } from '../../src/http';
import type { DefaultVectorTypes, StandardSchemaV1, VectorContext } from '../../src/types';

type UserInput = { body: { name: string }; params: { id: string }; query: { expand?: string } };
type UserOutput = { id: number; name: string };

declare const inputSchema: StandardSchemaV1<unknown, UserInput>;
declare const outputSchema: StandardSchemaV1<UserOutput, unknown>;

// route(): handler ctx.validatedInput is inferred from schema.input
{
  const definition = route({ method: 'get', path: '/users/:id', schema: { input: inputSchema } }, (ctx) => {
    expectTypeOf(ctx.validatedInput).toEqualTypeOf<UserInput>();
    return { ok: true };
  });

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

// depRoute(): same inference, options.deprecated present
{
  const definition = depRoute(
    { method: 'post', path: '/users', schema: { input: inputSchema, output: outputSchema } },
    (ctx) => {
      expectTypeOf(ctx.validatedInput).toEqualTypeOf<UserInput>();
      return { ok: true };
    }
  );

  expectTypeOf(definition.options.deprecated).toEqualTypeOf<boolean | undefined>();
}

// @ts-expect-error — `method` is required in options
route({ path: '/users' }, () => ({}));

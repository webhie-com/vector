import { expectTypeOf } from 'expect-type';
import type { DefaultVectorTypes, VectorContext } from '../../src/types';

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

type IsOptional = {} extends Pick<VectorContext<DefaultVectorTypes, InferredInput>, 'validatedInput'> ? true : false;

// @ts-expect-error — with `schema.input` the input type is required, so `true` is wrong here
expectTypeOf<IsOptional>().toEqualTypeOf<true>();

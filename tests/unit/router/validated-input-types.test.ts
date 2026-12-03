import type { DefaultVectorTypes, VectorContext } from '../../../src/types';

type Expect<T extends true> = T;
type IsOptional<T, K extends keyof T> = {} extends Pick<T, K> ? true : false;

type InferredInput = {
  body: { id: string };
  params: { eventId: string };
};

type CtxWithSchema = VectorContext<DefaultVectorTypes, InferredInput>;
type CtxWithoutSchema = VectorContext<DefaultVectorTypes>;

export type _validatedInputIsRequiredWhenSchemaExists = Expect<
  IsOptional<CtxWithSchema, 'validatedInput'> extends false ? true : false
>;

export type _validatedInputIsOptionalWithoutSchema = Expect<
  IsOptional<CtxWithoutSchema, 'validatedInput'> extends true ? true : false
>;

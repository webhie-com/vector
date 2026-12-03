import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import type { DefaultVectorTypes, VectorContext } from '../../../src/types';
import { makeRouter } from '../../helpers/router';

type Expect<T extends true> = T;
type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type IsOptional<T, K extends keyof T> = {} extends Pick<T, K> ? true : false;

// Schema output mirrors `z.object({ query: z.object({ active: z.coerce.boolean(), page: z.coerce.number() }) })`:
// coerced booleans/numbers at the `validatedInput` boundary only.
type InferredInput = {
  body: { id: string };
  params: { eventId: string };
  query: { active: boolean; page: number };
  cookies: { session: string };
};

type CtxWithSchema = VectorContext<DefaultVectorTypes, InferredInput>;
type CtxWithoutSchema = VectorContext<DefaultVectorTypes>;

export type _validatedInputIsRequiredWhenSchemaExists = Expect<
  IsOptional<CtxWithSchema, 'validatedInput'> extends false ? true : false
>;

export type _validatedInputIsOptionalWithoutSchema = Expect<
  IsOptional<CtxWithoutSchema, 'validatedInput'> extends true ? true : false
>;

// VEC-64: raw runtime types on the four unvalidated fields, schema types only on validatedInput.
export type _paramsStayRawStrings = Expect<Equals<CtxWithSchema['params'], Record<string, string>>>;
export type _queryStaysRawStrings = Expect<Equals<CtxWithSchema['query'], Record<string, string | string[]>>>;
export type _cookiesStayRawStrings = Expect<Equals<CtxWithSchema['cookies'], Record<string, string>>>;
export type _contentStaysRawUnknown = Expect<Equals<CtxWithSchema['content'], unknown>>;
export type _validatedInputCarriesCoercedTypes = Expect<Equals<CtxWithSchema['validatedInput'], InferredInput>>;

describe('validatedInput type-vs-runtime alignment (VEC-64)', () => {
  it('keeps raw strings on ctx.query while validatedInput carries the coerced boolean', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    const input = z.object({
      query: z.object({ active: z.coerce.boolean(), page: z.coerce.number() }),
    });

    let rawQuery: Record<string, string | string[]> | undefined;
    let validatedQuery: { active: boolean; page: number } | undefined;
    router.route({ method: 'GET', path: '/coerce', expose: true, schema: { input } }, async (ctx) => {
      rawQuery = ctx.query;
      validatedQuery = ctx.validatedInput.query;
      return { ok: true };
    });

    const res = await router.handle(new Request('http://localhost/coerce?active=true&page=7'));
    expect(res.status).toBe(200);
    expect(rawQuery).toEqual({ active: 'true', page: '7' });
    expect(validatedQuery).toEqual({ active: true, page: 7 });
    expect(typeof rawQuery?.active).toBe('string');
    expect(typeof validatedQuery?.active).toBe('boolean');
  });

  it('leaves ctx.content raw even when the schema types the body', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    const input = z.object({ body: z.object({ id: z.string() }) });

    let rawContent: unknown;
    router.route({ method: 'POST', path: '/raw-content', expose: true, schema: { input } }, async (ctx) => {
      rawContent = ctx.content;
      return { ok: true };
    });

    const res = await router.handle(
      new Request('http://localhost/raw-content', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'abc' }),
      })
    );
    expect(res.status).toBe(200);
    expect(rawContent).toEqual({ id: 'abc' });
  });
});

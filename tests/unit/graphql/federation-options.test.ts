// Unit tests for the `federation` option defaults: `federation: true`, the accepted versions, and
// the string form of `override`, read back from `_service { sdl }` and `_entities`.
import { describe, expect, test } from 'bun:test';
import { parse } from 'graphql';
import { z } from 'zod';
import { createGraphQLHandler, createSchema, gqlId, object, printSchemaWithDirectives } from '../../../src/graphql';

function productSchema(federation: Parameters<typeof createSchema>[0]['federation']) {
  const Product = object({
    name: 'Product',
    keys: 'id',
    schema: z.object({ id: gqlId(z.string()), price: z.number() }),
    fields: { price: { override: 'legacy' } },
    resolveReference: ({ ref }) => ({ id: String(ref.id), price: 1 }),
  });
  return createSchema({ federation, objects: [Product] });
}

async function post(schema: ReturnType<typeof createSchema>, body: Record<string, unknown>) {
  const handler = createGraphQLHandler({ schema });
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  return (await response.json()) as { data?: Record<string, any>; errors?: { message: string; extensions?: any }[] };
}

const sdlOf = async (schema: ReturnType<typeof createSchema>) =>
  ((await post(schema, { query: '{ _service { sdl } }' })).data?._service.sdl ?? '') as string;

const entities = (count: number) => ({
  query: 'query($reps: [_Any!]!) { _entities(representations: $reps) { ... on Product { id } } }',
  variables: { reps: Array.from({ length: count }, (_, i) => ({ __typename: 'Product', id: String(i) })) },
});

describe('federation option', () => {
  // @behaviour GQL-FED-001
  test('federation: true links Federation 2.7 and allows at most 100 representations', async () => {
    const schema = productSchema(true);
    expect(await sdlOf(schema)).toContain('@link(url: "https://specs.apollo.dev/federation/v2.7"');

    const atLimit = await post(schema, entities(100));
    expect(atLimit.errors).toBeUndefined();
    expect(atLimit.data?._entities).toHaveLength(100);

    const overLimit = await post(schema, entities(101));
    expect(overLimit.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(overLimit.errors?.[0]?.message).toContain('maximum allowed is 100');
  });

  // @behaviour GQL-FED-002
  test.each(['2.0', '2.3', '2.7'] as const)('federation: { version: %p } links that version', async (version) => {
    const sdl = await sdlOf(productSchema({ version }));
    expect(sdl).toContain(`@link(url: "https://specs.apollo.dev/federation/v${version}"`);
    expect(sdl.match(/specs\.apollo\.dev\/federation\/v[\d.]+/g)).toEqual([`specs.apollo.dev/federation/v${version}`]);
  });

  // @behaviour GQL-FED-006
  test('override given as a string emits @override(from: ...)', async () => {
    expect(await sdlOf(productSchema(true))).toContain('price: Float! @override(from: "legacy")');
  });

  // @behaviour GQL-FED-011
  test('printSchemaWithDirectives prints a federated schema as parseable SDL with Federation directives', () => {
    const sdl = printSchemaWithDirectives(productSchema(true));
    expect(() => parse(sdl)).not.toThrow();
    expect(sdl).toMatch(/directive @key\(fields: [^)]*\) repeatable on OBJECT/);
    expect(sdl).toMatch(/directive @override\(from: String!/);
    expect(sdl).toContain('type Product @key(fields: "id")');
    expect(sdl).toContain('price: Float! @override(from: "legacy")');
  });
});

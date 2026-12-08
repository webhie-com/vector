// Regression tests for VEC-104 (audit GQLS-5). Before the fix a schema pinned to `federation: { version:
// '2.0' }` still emitted `@composeDirective` (Federation 2.1) and `@override(label:)` (2.7) under a
// `@link` to v2.0, which composition rejects. Documented contract (docs/graphql.md, "Apollo Federation v2
// and External Fields"): `createSchema()` throws a `ConfigurationError` when a Federation directive or
// argument it would emit needs a newer version than the pinned one: `@composeDirective` needs 2.1,
// `@interfaceObject` 2.3 and `@override(label:)` 2.7.
import { describe, expect, test } from 'bun:test';
import { DirectiveLocation } from 'graphql';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors';
import { createGraphQLHandler, createSchema, type FederationVersion, gqlId, object, query } from '../../../src/graphql';

/** Every version a schema can pin. */
const VERSIONS: readonly FederationVersion[] = ['2.0', '2.3', '2.7'];

/** Below the version a feature needs, at it (2.1 cannot be pinned) and above it. */
const NEEDS_2_1 = { '2.0': 'throws', '2.3': 'builds', '2.7': 'builds' } as const;
const NEEDS_2_3 = { '2.0': 'throws', '2.3': 'builds', '2.7': 'builds' } as const;
const NEEDS_2_7 = { '2.0': 'throws', '2.3': 'throws', '2.7': 'builds' } as const;

const ProductSchema = z.object({ id: gqlId(z.string()), price: z.number() });

/** A version-gated feature, the version it needs, a schema using it, and the SDL it prints. */
interface Feature {
  readonly label: string;
  readonly needs: string;
  /** What `createSchema()` does under each pinned version. */
  readonly outcome: Readonly<Record<FederationVersion, 'throws' | 'builds'>>;
  /** `@name` or `@name(arg:)`, as the error names it. */
  readonly names: string;
  readonly build: (version: FederationVersion) => ReturnType<typeof createSchema>;
  readonly sdl: string;
}

const product = (fields: Parameters<typeof object>[0]['fields'], directives?: { name: string }[]) =>
  object({
    name: 'Product',
    keys: 'id',
    schema: ProductSchema,
    directives,
    fields,
    resolveReference: ({ ref }) => ({ id: String(ref.id), price: 1 }),
  });

const FEATURES: readonly Feature[] = [
  {
    label: 'schemaDirectives @composeDirective',
    needs: '2.1',
    outcome: NEEDS_2_1,
    names: '@composeDirective',
    build: (version) =>
      createSchema({
        federation: { version },
        directives: [{ name: 'custom', locations: [DirectiveLocation.OBJECT] }],
        schemaDirectives: [{ name: 'composeDirective', args: { name: '@custom' } }],
        objects: [product(undefined, [{ name: 'custom' }])],
      }),
    sdl: '@composeDirective(name: "@custom")',
  },
  {
    label: 'object directives @interfaceObject',
    needs: '2.3',
    outcome: NEEDS_2_3,
    names: '@interfaceObject',
    build: (version) =>
      createSchema({ federation: { version }, objects: [product(undefined, [{ name: 'interfaceObject' }])] }),
    sdl: 'type Product @interfaceObject @key(fields: "id")',
  },
  {
    label: 'field override: { from, label }',
    needs: '2.7',
    outcome: NEEDS_2_7,
    names: '@override(label:)',
    build: (version) =>
      createSchema({
        federation: { version },
        objects: [product({ price: { override: { from: 'legacy', label: 'percent(50)' } } })],
      }),
    sdl: '@override(from: "legacy", label: "percent(50)")',
  },
  {
    label: 'field directives @override with a label',
    needs: '2.7',
    outcome: NEEDS_2_7,
    names: '@override(label:)',
    build: (version) =>
      createSchema({
        federation: { version },
        objects: [
          product({ price: { directives: [{ name: 'override', args: { from: 'legacy', label: 'percent(5)' } }] } }),
        ],
      }),
    sdl: '@override(from: "legacy", label: "percent(5)")',
  },
  {
    label: 'query field directives @override with a label',
    needs: '2.7',
    outcome: NEEDS_2_7,
    names: '@override(label:)',
    build: (version) =>
      createSchema({
        federation: { version },
        query: {
          top: query({
            output: z.string(),
            directives: [{ name: 'override', args: { from: 'legacy', label: 'percent(5)' } }],
            handler: () => 'p1',
          }),
        },
      }),
    sdl: 'top: String! @override(from: "legacy", label: "percent(5)")',
  },
];

async function subgraphSdl(schema: ReturnType<typeof createSchema>): Promise<string> {
  const response = await createGraphQLHandler({ schema })({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: '{ _service { sdl } }' }),
    }),
  });
  const body = (await response.json()) as { data: { _service: { sdl: string } } };
  return body.data._service.sdl;
}

const cases = FEATURES.flatMap((feature) =>
  VERSIONS.map((version) => ({ ...feature, version, expected: feature.outcome[version] }))
);

describe('VEC-104: a pinned Federation version rejects directives and arguments it does not have', () => {
  // @behaviour GQL-FED-015 GQL-FED-002
  test.each(
    cases.filter(({ expected }) => expected === 'throws')
  )('$label under version $version throws (needs $needs)', ({ build, version, needs, names }) => {
    let thrown: unknown;
    try {
      build(version);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ConfigurationError);
    const message = (thrown as Error).message;
    expect(message).toContain(names);
    expect(message).toContain(`Federation ${needs}`);
    expect(message).toContain(`"${version}"`);
  });

  // @behaviour GQL-FED-015 GQL-FED-002 GQL-FED-006 GQL-FED-007
  test.each(
    cases.filter(({ expected }) => expected === 'builds')
  )('control: $label under version $version builds and links v$version', async ({ build, version, sdl }) => {
    const printed = await subgraphSdl(build(version));
    expect(printed).toContain(`https://specs.apollo.dev/federation/v${version}`);
    expect(printed).toContain(sdl);
  });

  // @behaviour GQL-FED-015 GQL-FED-006
  test.each(VERSIONS)('control: override without a label and the 2.0 directives build under %s', async (version) => {
    const schema = createSchema({
      federation: { version },
      objects: [product({ price: { override: 'legacy', shareable: true, tags: ['catalog'], inaccessible: false } })],
    });
    const printed = await subgraphSdl(schema);
    expect(printed).toContain('@override(from: "legacy")');
  });
});

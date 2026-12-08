import { describe, expect, it, test } from 'bun:test';
import {
  buildSchema,
  DirectiveLocation,
  GraphQLEnumType,
  GraphQLInt,
  GraphQLScalarType,
  GraphQLString,
  Kind,
  parse,
} from 'graphql';
import { z } from 'zod';
import { ConfigurationError } from '../../../src/errors';
import {
  createGraphQLHandler,
  createSchema,
  defineLoaders,
  type FederationKeyDef,
  type FederationOptions,
  gqlId,
  listOf,
  object,
  printSchemaWithDirectives,
  query,
} from '../../../src/graphql';

async function postGraphQL(
  handler: ReturnType<typeof createGraphQLHandler>,
  body: Record<string, unknown>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await handler({
    request: new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  return {
    status: response.status,
    json: (await response.json()) as Record<string, unknown>,
  };
}

describe('custom directives, printSchemaWithDirectives, and Apollo Federation v2', () => {
  // @behaviour GQL-FED-011
  it('prints custom directive definitions and applications across schema, scalars, types, enums, inputs, and fields', () => {
    const CacheScopeEnum = new GraphQLEnumType({
      name: 'CacheScope',
      values: {
        PUBLIC: { value: 'PUBLIC' },
        PRIVATE: { value: 'PRIVATE' },
      },
    });

    const UrlScalar = new GraphQLScalarType({
      name: 'URL',
      description: 'Valid RFC-3986 URL',
      specifiedByURL: 'https://www.rfc-editor.org/rfc/rfc3986',
      extensions: {
        directives: [{ name: 'tag', args: { name: 'public-scalar' } }],
      },
      serialize: (v) => String(v),
      parseValue: (v) => String(v),
      parseLiteral: (ast) => (ast.kind === Kind.STRING ? ast.value : null),
    });

    const Article = object({
      name: 'Article',
      description: 'Published article',
      schema: z.object({
        id: gqlId(z.string()),
        title: z.string(),
        homepage: z.string(),
      }),
      fieldTypes: { homepage: 'URL' },
      directives: [{ name: 'cacheControl', args: { maxAge: 120, scope: 'PUBLIC' } }],
      fields: {
        title: {
          directives: [
            { name: 'tag', args: { name: 'editorial' } },
            { name: 'meta', args: { flags: [true, false], config: { level: 2, label: 'a "quoted" label' } } },
          ],
          deprecation: 'Use headline instead',
        },
      },
    });

    const schema = createSchema({
      scalars: [UrlScalar],
      directives: [
        {
          name: 'cacheControl',
          description: 'HTTP caching hint',
          locations: [DirectiveLocation.OBJECT, DirectiveLocation.FIELD_DEFINITION],
          args: {
            maxAge: { type: GraphQLInt, defaultValue: 60 },
            scope: { type: CacheScopeEnum },
          },
        },
        {
          name: 'tag',
          locations: [DirectiveLocation.SCALAR, DirectiveLocation.FIELD_DEFINITION, DirectiveLocation.OBJECT],
          isRepeatable: true,
          args: {
            name: { type: GraphQLString },
          },
        },
        {
          name: 'schemaMeta',
          locations: [DirectiveLocation.SCHEMA],
          args: {
            owner: { type: GraphQLString },
          },
        },
      ],
      schemaDirectives: [{ name: 'schemaMeta', args: { owner: 'platform' } }],
      objects: [Article],
      query: {
        article: query({
          schema: {
            input: z.object({ id: gqlId(z.string()) }),
            output: Article,
          },
          directives: [{ name: 'cacheControl', args: { maxAge: 30, scope: 'PRIVATE' } }],
          handler: ({ args }) => ({ id: args.id, title: 'Hello', homepage: 'https://example.com' }),
        }),
      },
    });

    const sdl = printSchemaWithDirectives(schema);

    // Must be valid parseable GraphQL SDL
    expect(() => parse(sdl)).not.toThrow();

    expect(sdl).toContain('schema @schemaMeta(owner: "platform")');
    expect(sdl).toContain('directive @cacheControl(maxAge: Int = 60, scope: CacheScope) on OBJECT | FIELD_DEFINITION');
    expect(sdl).toContain('directive @tag(name: String) repeatable on SCALAR | FIELD_DEFINITION | OBJECT');
    expect(sdl).toContain(
      'scalar URL @tag(name: "public-scalar") @specifiedBy(url: "https://www.rfc-editor.org/rfc/rfc3986")'
    );
    expect(sdl).toContain('type Article @cacheControl(maxAge: 120, scope: PUBLIC)');
    expect(sdl).toContain('@tag(name: "editorial")');
    expect(sdl).toContain('@meta(flags: [true, false], config: { level: 2, label: "a \\"quoted\\" label" })');
    expect(sdl).toContain('@deprecated(reason: "Use headline instead")');
    expect(sdl).toContain('article(id: ID!): Article! @cacheControl(maxAge: 30, scope: PRIVATE)');

    // Also works on SDL-built GraphQLSchema (AST directives, interfaces, unions, enums, inputs)
    const sdlBuilt = buildSchema(`
      directive @audit on FIELD_DEFINITION | INPUT_OBJECT | ENUM | ENUM_VALUE | UNION | INTERFACE
      interface Node @audit {
        id: ID!
      }
      enum Status @audit {
        ACTIVE
        ARCHIVED @deprecated(reason: "Old")
      }
      input Filter @audit {
        """Filter term"""
        term: String = "all"
      }
      type A implements Node { id: ID! }
      type B implements Node { id: ID! }
      union Choice @audit = A | B
      type Query {
        ping(
          """Target host"""
          host: String = "localhost"
        ): Status! @audit
        search(filter: Filter): Choice
      }
    `);
    const printedBuilt = printSchemaWithDirectives(sdlBuilt);
    expect(() => parse(printedBuilt)).not.toThrow();
    expect(printedBuilt).toContain('directive @audit on FIELD_DEFINITION');
    expect(printedBuilt).toContain('interface Node @audit');
    expect(printedBuilt).toContain('enum Status @audit');
    expect(printedBuilt).toContain('ARCHIVED @deprecated(reason: "Old")');
    expect(printedBuilt).toContain('input Filter @audit');
    expect(printedBuilt).toContain('union Choice @audit = A | B');
    expect(printedBuilt).toContain('ping(\n    """Target host"""\n    host: String = "localhost"\n  ): Status! @audit');
  });

  // @behaviour GQL-FED-003 GQL-FED-004 GQL-FED-005 GQL-FED-006
  it('emits spec-compliant Federation v2 _service { sdl } with all Federation directives and omits boilerplate & empty Query', async () => {
    // Entity-only subgraph (NO user-defined Query fields!)
    const Product = object({
      name: 'Product',
      schema: z.object({
        id: gqlId(z.string()),
        sku: z.string(),
        weight: z.number(),
        price: z.number(),
        internalMargin: z.number(),
      }),
      keys: ['id', { fields: 'sku', resolvable: false }],
      shareable: true,
      tags: ['catalog', 'public'],
      externalFields: ['weight'],
      fields: {
        price: {
          shareable: true,
          override: { from: 'legacy-pricing', label: 'percent(50)' },
        },
        internalMargin: {
          inaccessible: true,
        },
        shippingEstimate: {
          requires: 'weight',
          schema: { output: z.number() },
          handler: ({ parent }) => parent.weight * 1.5,
        },
      },
      resolveReference: ({ ref }) => ({
        id: String(ref.id),
        sku: 'SKU-1',
        weight: Number(ref.weight ?? 2),
        price: 19.99,
        internalMargin: 4.5,
      }),
    });

    // External entity stub WITHOUT `schema` — declares externalFields + computed extension field!
    const UserStub = object({
      name: 'User',
      external: true,
      keys: 'id',
      externalFields: ['id', 'tier'],
      fieldTypes: { id: 'ID', tier: 'String' },
      fields: {
        recommendedProducts: {
          provides: 'sku',
          tags: ['recommendations'],
          schema: { output: listOf(Product) },
          handler: ({ parent }) => [
            {
              id: `rec-${String(parent.id)}`,
              sku: `SKU-${String(parent.tier ?? 'STD')}`,
              weight: 3,
              price: 9.99,
              internalMargin: 1,
            },
          ],
        },
      },
    });

    // Non-resolvable reference-only entity (`resolvable: false`) — MUST NOT appear in `_Entity` union
    const BrandRef = object({
      name: 'Brand',
      keys: { fields: 'id', resolvable: false },
      inaccessible: true,
      schema: z.object({ id: gqlId(z.string()) }),
    });

    const schema = createSchema({
      federation: { version: '2.7' },
      directives: [{ name: 'audit', locations: [DirectiveLocation.FIELD_DEFINITION] }],
      objects: [Product, UserStub, BrandRef],
    });

    // `_Entity` union includes Product and User, NOT Brand (resolvable: false)
    const entityUnion = schema.getType('_Entity');
    expect(entityUnion).toBeDefined();
    const entityMemberNames = schema
      .getPossibleTypes(entityUnion as Parameters<typeof schema.getPossibleTypes>[0])
      .map((t) => t.name);
    expect(entityMemberNames).toEqual(['Product', 'User']);

    // Query `_service { sdl }` on BOTH compiledExecution: true and false
    for (const compiledExecution of [true, false]) {
      const handler = createGraphQLHandler({ schema, compiledExecution });
      const res = await postGraphQL(handler, { query: '{ _service { sdl } }' });
      expect(res.status).toBe(200);
      expect(res.json.errors).toBeUndefined();

      const sdl = (res.json.data as { _service: { sdl: string } })._service.sdl;

      // Must parse cleanly as valid GraphQL SDL
      expect(() => parse(sdl)).not.toThrow();

      // Spec-compliant @link header with used Federation v2 directives
      expect(sdl).toContain('extend schema @link(url: "https://specs.apollo.dev/federation/v2.7", import: [');
      expect(sdl).toContain('"@key"');
      expect(sdl).toContain('"@external"');
      expect(sdl).toContain('"@requires"');
      expect(sdl).toContain('"@provides"');
      expect(sdl).toContain('"@shareable"');
      expect(sdl).toContain('"@override"');
      expect(sdl).toContain('"@inaccessible"');
      expect(sdl).toContain('"@tag"');

      // Omits Federation boilerplate types, directive definitions, and entity-only `type Query`
      expect(sdl).not.toContain('type _Service');
      expect(sdl).not.toContain('union _Entity');
      expect(sdl).not.toContain('scalar _Any');
      expect(sdl).not.toContain('scalar _FieldSet');
      expect(sdl).not.toContain('directive @key');
      expect(sdl).not.toContain('type Query');
      expect(sdl).not.toContain('_service');
      expect(sdl).not.toContain('_entities');

      // Keeps custom directive definitions
      expect(sdl).toContain('directive @audit on FIELD_DEFINITION');

      // Preserves exact Federation directive applications on types and fields
      expect(sdl).toContain(
        'type Product @key(fields: "id") @key(fields: "sku", resolvable: false) @shareable @tag(name: "catalog") @tag(name: "public")'
      );
      expect(sdl).toContain('weight: Float! @external');
      expect(sdl).toContain('price: Float! @shareable @override(from: "legacy-pricing", label: "percent(50)")');
      expect(sdl).toContain('internalMargin: Float! @inaccessible');
      expect(sdl).toContain('shippingEstimate: Float! @requires(fields: "weight")');
      expect(sdl).toContain('type User @key(fields: "id")');
      expect(sdl).toContain('id: ID! @external');
      expect(sdl).toContain('tier: String! @external');
      expect(sdl).toContain('recommendedProducts: [Product!]! @provides(fields: "sku") @tag(name: "recommendations")');
      expect(sdl).toContain('type Brand @key(fields: "id", resolvable: false) @inaccessible');
    }

    // External stub default `resolveReference` returns `ref` cleanly so computed extension fields receive parent keys
    for (const compiledExecution of [true, false]) {
      const handler = createGraphQLHandler({ schema, compiledExecution });
      const res = await postGraphQL(handler, {
        query: `query($reps: [_Any!]!) {
          _entities(representations: $reps) {
            __typename
            ... on User {
              id
              recommendedProducts { id sku shippingEstimate }
            }
          }
        }`,
        variables: {
          reps: [{ __typename: 'User', id: 'u-9', tier: 'PRO' }],
        },
      });
      expect(res.json).toEqual({
        data: {
          _entities: [
            {
              __typename: 'User',
              id: 'u-9',
              recommendedProducts: [{ id: 'rec-u-9', sku: 'SKU-PRO', shippingEstimate: 4.5 }],
            },
          ],
        },
      });
    }
  });

  it('batches _entities resolveReference lookups concurrently via defineLoaders into ONE batch on both compiled and fallback execution', async () => {
    const userBatches: Array<readonly string[]> = [];
    const productBatches: Array<readonly string[]> = [];

    const userDb = new Map<string, Readonly<{ id: string; name: string }>>([
      ['u1', Object.freeze({ id: 'u1', name: 'Alice' })],
      ['u2', Object.freeze({ id: 'u2', name: 'Bob' })],
      ['u3', Object.freeze({ id: 'u3', name: 'Carol' })],
    ]);
    const productDb = new Map<string, Readonly<{ id: string; title: string }>>([
      ['p1', Object.freeze({ id: 'p1', title: 'Widget' })],
      ['p2', Object.freeze({ id: 'p2', title: 'Gadget' })],
    ]);

    const loaders = defineLoaders({
      userById: async (ids: readonly string[]) => {
        userBatches.push([...ids]);
        return ids.map((id) => userDb.get(id) ?? null);
      },
      productById: async (ids: readonly string[]) => {
        productBatches.push([...ids]);
        return ids.map((id) => productDb.get(id) ?? null);
      },
    });

    type MyLoaders = ReturnType<typeof loaders.create>;

    const User = object({
      name: 'User',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()), name: z.string() }),
      resolveReference: ({ ref, ctx }) => (ctx.loaders as MyLoaders).userById.load(String(ref.id)),
    });

    const Product = object({
      name: 'Product',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()), title: z.string() }),
      resolveReference: ({ ref, ctx }) => (ctx.loaders as MyLoaders).productById.load(String(ref.id)),
    });

    const schema = createSchema({
      federation: { version: '2.3', maxRepresentations: 5 },
      loaders,
      objects: [User, Product],
      query: {
        health: query({ output: z.string(), handler: () => 'ok' }),
      },
    });

    // Subgraph WITH user query keeps `type Query { health: String! }` without `_service`/`_entities`
    for (const compiledExecution of [true, false]) {
      userBatches.length = 0;
      productBatches.length = 0;
      const handler = createGraphQLHandler({ schema, compiledExecution });

      const sdlRes = await postGraphQL(handler, { query: '{ _service { sdl } }' });
      const sdl = (sdlRes.json.data as { _service: { sdl: string } })._service.sdl;
      expect(sdl).toContain('extend schema @link(url: "https://specs.apollo.dev/federation/v2.3"');
      expect(sdl).toContain('type Query {\n  health: String!\n}');
      expect(sdl).not.toContain('_service');
      expect(sdl).not.toContain('_entities');

      const entRes = await postGraphQL(handler, {
        query: `query($reps: [_Any!]!) {
          _entities(representations: $reps) {
            __typename
            ... on User { id name }
            ... on Product { id title }
          }
        }`,
        variables: {
          reps: [
            { __typename: 'User', id: 'u1' },
            { __typename: 'Product', id: 'p1' },
            { __typename: 'User', id: 'u2' },
            { __typename: 'Product', id: 'p2' },
            { __typename: 'User', id: 'u3' },
          ],
        },
      });

      expect(entRes.status).toBe(200);
      expect(entRes.json).toEqual({
        data: {
          _entities: [
            { __typename: 'User', id: 'u1', name: 'Alice' },
            { __typename: 'Product', id: 'p1', title: 'Widget' },
            { __typename: 'User', id: 'u2', name: 'Bob' },
            { __typename: 'Product', id: 'p2', title: 'Gadget' },
            { __typename: 'User', id: 'u3', name: 'Carol' },
          ],
        },
      });

      // PROVES 1 batch call per loader across all 5 interleaved representations!
      expect(userBatches).toEqual([['u1', 'u2', 'u3']]);
      expect(productBatches).toEqual([['p1', 'p2']]);
    }
  });

  it('enforces maxRepresentations and validates representations BEFORE calling any resolveReference', async () => {
    let resolveRefCalls = 0;

    const Item = object({
      name: 'Item',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()) }),
      resolveReference: ({ ref }) => {
        resolveRefCalls += 1;
        return { id: String(ref.id) };
      },
    });

    const schema = createSchema({
      federation: { maxRepresentations: 2 },
      objects: [Item],
    });

    for (const compiledExecution of [true, false]) {
      resolveRefCalls = 0;
      const handler = createGraphQLHandler({ schema, compiledExecution });

      // Exceeding maxRepresentations (3 > 2)
      const overflowRes = await postGraphQL(handler, {
        query: 'query($reps: [_Any!]!) { _entities(representations: $reps) { ... on Item { id } } }',
        variables: {
          reps: [
            { __typename: 'Item', id: '1' },
            { __typename: 'Item', id: '2' },
            { __typename: 'Item', id: '3' },
          ],
        },
      });
      const overflowErrors = overflowRes.json.errors as Array<{ message: string; extensions?: { code?: string } }>;
      expect(overflowErrors).toHaveLength(1);
      expect(overflowErrors[0]?.extensions?.code).toBe('BAD_USER_INPUT');
      expect(overflowErrors[0]?.message).toContain('maximum allowed is 2');
      expect(resolveRefCalls).toBe(0);

      // Invalid representation: non-object
      const nonObjRes = await postGraphQL(handler, {
        query: 'query($reps: [_Any!]!) { _entities(representations: $reps) { ... on Item { id } } }',
        variables: { reps: ['not-an-object'] },
      });
      expect((nonObjRes.json.errors as Array<{ extensions?: { code?: string } }>)[0]?.extensions?.code).toBe(
        'BAD_USER_INPUT'
      );
      expect(resolveRefCalls).toBe(0);

      // Invalid representation: missing __typename
      const noTypeRes = await postGraphQL(handler, {
        query: 'query($reps: [_Any!]!) { _entities(representations: $reps) { ... on Item { id } } }',
        variables: { reps: [{ id: '1' }] },
      });
      expect((noTypeRes.json.errors as Array<{ extensions?: { code?: string } }>)[0]?.extensions?.code).toBe(
        'BAD_USER_INPUT'
      );
      expect(resolveRefCalls).toBe(0);

      // Invalid representation: unknown entity type (even when item 0 was valid, upfront check prevents ANY resolveReference!)
      const unknownTypeRes = await postGraphQL(handler, {
        query: 'query($reps: [_Any!]!) { _entities(representations: $reps) { ... on Item { id } } }',
        variables: {
          reps: [
            { __typename: 'Item', id: '1' },
            { __typename: 'Ghost', id: '2' },
          ],
        },
      });
      expect((unknownTypeRes.json.errors as Array<{ extensions?: { code?: string } }>)[0]?.extensions?.code).toBe(
        'BAD_USER_INPUT'
      );
      expect(resolveRefCalls).toBe(0);
    }
    // Subgraph with federation: true boolean shorthand, string override shorthand, null entity, and isolated entity error
    const Mini = object({
      name: 'Mini',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()), label: z.string() }),
      fields: {
        label: { override: 'old-service' },
      },
      resolveReference: ({ ref }) => {
        if (ref.id === 'missing') {
          return null;
        }
        if (ref.id === 'boom') {
          throw new Error('entity boom');
        }
        return { id: String(ref.id), label: `mini-${String(ref.id)}` };
      },
    });
    const miniSchema = createSchema({
      federation: true,
      objects: [Mini],
    });
    const miniHandler = createGraphQLHandler({ schema: miniSchema, maskErrors: true });
    const miniSdlRes = await postGraphQL(miniHandler, { query: '{ _service { sdl } }' });
    const miniSdl = (miniSdlRes.json.data as { _service: { sdl: string } })._service.sdl;
    expect(miniSdl).toContain('extend schema @link(url: "https://specs.apollo.dev/federation/v2.7"');
    expect(miniSdl).toContain('label: String! @override(from: "old-service")');

    const miniEntRes = await postGraphQL(miniHandler, {
      query: 'query($reps: [_Any!]!) { _entities(representations: $reps) { ... on Mini { id label } } }',
      variables: {
        reps: [
          { __typename: 'Mini', id: '1' },
          { __typename: 'Mini', id: 'missing' },
        ],
      },
    });
    expect(miniEntRes.json).toEqual({
      data: {
        _entities: [{ id: '1', label: 'mini-1' }, null],
      },
    });
  });

  it('rejects invalid federation configuration options with ConfigurationError', () => {
    expect(() =>
      createSchema({
        federation: { version: '1.0' as '2.7' },
        query: { ping: query({ output: z.string(), handler: () => 'pong' }) },
      })
    ).toThrow(ConfigurationError);

    expect(() =>
      createSchema({
        federation: { maxRepresentations: 0 },
        query: { ping: query({ output: z.string(), handler: () => 'pong' }) },
      })
    ).toThrow(ConfigurationError);

    expect(() =>
      createSchema({
        federation: true,
        objects: [object({ name: 'BadKey', keys: '   ', schema: z.object({ id: z.string() }) })],
      })
    ).toThrow(ConfigurationError);
  });

  it('prints valid parseable block-string descriptions ending in \\, \\", \\\\", and """', () => {
    const trickyDescriptions = [
      'ends with backslash \\',
      'ends with escaped quote \\"',
      'ends with double backslash quote \\\\"',
      'ends with triple quotes """',
      'multiline\nwith """ inside\nand trailing \\',
    ];

    const Obj = object({
      name: 'DocObj',
      description: trickyDescriptions[0],
      schema: z.object({
        id: gqlId(z.string()),
        a: z.string(),
        b: z.string(),
        c: z.string(),
        d: z.string(),
      }),
      fields: {
        a: { description: trickyDescriptions[1] },
        b: { description: trickyDescriptions[2] },
        c: { description: trickyDescriptions[3] },
        d: { description: trickyDescriptions[4] },
      },
    });

    const schema = createSchema({
      objects: [Obj],
      query: {
        doc: query({
          description: 'Query desc ending with \\"',
          output: Obj,
          handler: () => ({ id: '1', a: 'a', b: 'b', c: 'c', d: 'd' }),
        }),
      },
    });

    const sdl = printSchemaWithDirectives(schema);
    const parsed = parse(sdl);
    expect(parsed.definitions.length).toBeGreaterThan(0);

    // Verify exact description round-trip from parsed AST
    const docObjDef = parsed.definitions.find(
      (def) => def.kind === Kind.OBJECT_TYPE_DEFINITION && def.name.value === 'DocObj'
    );
    expect(docObjDef?.kind).toBe(Kind.OBJECT_TYPE_DEFINITION);
    const objAst = docObjDef as Extract<typeof docObjDef, { kind: typeof Kind.OBJECT_TYPE_DEFINITION }>;
    expect(objAst.description?.value).toBe(trickyDescriptions[0]);
    const fieldsByName = new Map(objAst.fields?.map((f) => [f.name.value, f.description?.value]));
    expect(fieldsByName.get('a')).toBe(trickyDescriptions[1]);
    expect(fieldsByName.get('b')).toBe(trickyDescriptions[2]);
    expect(fieldsByName.get('c')).toBe(trickyDescriptions[3]);
    expect(fieldsByName.get('d')).toBe(trickyDescriptions[4]);
  });

  // @behaviour GQL-FED-007
  it('includes schema-level Federation directives (e.g. @composeDirective) in _service { sdl } @link(import: [...])', async () => {
    const User = object({
      name: 'User',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()) }),
      directives: [{ name: 'custom' }],
      resolveReference: ({ ref }) => ({ id: String(ref.id) }),
    });

    const schema = createSchema({
      federation: { version: '2.7' },
      directives: [{ name: 'custom', locations: [DirectiveLocation.OBJECT] }],
      schemaDirectives: [{ name: 'composeDirective', args: { name: '@custom' } }],
      objects: [User],
    });

    const handler = createGraphQLHandler({ schema });
    const res = await postGraphQL(handler, { query: '{ _service { sdl } }' });
    expect(res.status).toBe(200);
    expect(res.json.errors).toBeUndefined();

    const sdl = (res.json.data as { _service: { sdl: string } })._service.sdl;
    expect(() => parse(sdl)).not.toThrow();
    expect(sdl).toContain(
      'extend schema @link(url: "https://specs.apollo.dev/federation/v2.7", import: ["@key", "@composeDirective"]) @composeDirective(name: "@custom")'
    );
    expect(sdl).toContain('directive @custom on OBJECT');
    expect(sdl).toContain('type User @custom @key(fields: "id")');
  });

  it('rejects Federation reserved internal type names with ConfigurationError when federation is enabled (but allows them when disabled)', () => {
    const reservedNames = ['_Service', '_Entity', '_Any', '_FieldSet', 'link__Import', 'link__Purpose'];

    for (const reserved of reservedNames) {
      // Reserved object name when federation: true -> ConfigurationError
      expect(() =>
        createSchema({
          federation: true,
          objects: [object({ name: reserved, schema: z.object({ id: z.string() }) })],
        })
      ).toThrow(ConfigurationError);

      // Reserved scalar name when federation: true -> ConfigurationError
      const badScalar = new GraphQLScalarType({
        name: reserved,
        serialize: (v) => v,
        parseValue: (v) => v,
      });
      expect(() =>
        createSchema({
          federation: true,
          scalars: [badScalar],
          query: { ok: query({ output: z.string(), handler: () => 'ok' }) },
        })
      ).toThrow(ConfigurationError);
    }

    // When federation is disabled, `_Service` is a normal valid GraphQL identifier
    expect(() =>
      createSchema({
        objects: [object({ name: '_Service', schema: z.object({ ok: z.boolean() }) })],
        query: { ping: query({ output: z.string(), handler: () => 'pong' }) },
      })
    ).not.toThrow();
  });

  it('resolves two distinct entity types returning the same shared Object.freeze() reference cleanly on both compiled and fallback execution', async () => {
    const sharedFrozen = Object.freeze({
      id: 'shared-1',
      name: 'Ada',
      title: 'Shared Widget',
    });

    const User = object({
      name: 'User',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()), name: z.string() }),
      resolveReference: () => sharedFrozen,
    });

    const Product = object({
      name: 'Product',
      keys: 'id',
      schema: z.object({ id: gqlId(z.string()), title: z.string() }),
      resolveReference: () => sharedFrozen,
    });

    const schema = createSchema({
      federation: true,
      objects: [User, Product],
    });

    for (const compiledExecution of [true, false]) {
      const handler = createGraphQLHandler({ schema, compiledExecution });
      const res = await postGraphQL(handler, {
        query: `query($reps: [_Any!]!) {
          _entities(representations: $reps) {
            __typename
            ... on User { id name }
            ... on Product { id title }
          }
        }`,
        variables: {
          reps: [
            { __typename: 'User', id: 'shared-1' },
            { __typename: 'Product', id: 'shared-1' },
          ],
        },
      });

      expect(res.status).toBe(200);
      expect(res.json).toEqual({
        data: {
          _entities: [
            { __typename: 'User', id: 'shared-1', name: 'Ada' },
            { __typename: 'Product', id: 'shared-1', title: 'Shared Widget' },
          ],
        },
      });
    }

    // Original frozen object was never mutated
    expect(Object.isFrozen(sharedFrozen)).toBe(true);
    expect('__typename' in sharedFrozen).toBe(false);
  });
});

// VEC-97 (audit GQLS-4): a resolvable entity that is not `external` and has no `resolveReference` used to
// build, and then every `_entities` request for it failed with INTERNAL_SERVER_ERROR. `createSchema()` now
// rejects it at build time, naming the type (docs/graphql.md, "Apollo Federation v2", Entity keys).
describe('VEC-97: resolvable entities need resolveReference at build time', () => {
  const ProductSchema = z.object({ id: gqlId(z.string()), sku: z.string() });

  const RESOLVABLE_KEYS: readonly { label: string; keys: FederationKeyDef | readonly FederationKeyDef[] }[] = [
    { label: "keys: 'id'", keys: 'id' },
    { label: "keys: 'id sku' (composite)", keys: 'id sku' },
    { label: 'keys: { fields, resolvable: true }', keys: { fields: 'id', resolvable: true } },
    { label: 'one resolvable key among non-resolvable ones', keys: [{ fields: 'sku', resolvable: false }, 'id'] },
  ];
  const FEDERATION: readonly { label: string; federation: true | FederationOptions }[] = [
    { label: 'federation: true', federation: true },
    { label: "version '2.0'", federation: { version: '2.0' } },
    { label: "version '2.3'", federation: { version: '2.3' } },
  ];
  const cases = RESOLVABLE_KEYS.flatMap((k) =>
    FEDERATION.map((f) => ({ ...k, ...f, label: `${k.label}, ${f.label}` }))
  );

  function buildError(build: () => unknown): ConfigurationError {
    try {
      build();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      return error as ConfigurationError;
    }
    throw new Error('expected createSchema() to throw');
  }

  // @behaviour GQL-FED-014
  test.each(cases)('throws naming the type for $label', ({ keys, federation }) => {
    const Product = object({ name: 'Product', schema: ProductSchema, keys });

    const error = buildError(() => createSchema({ federation, objects: [Product] }));

    expect(error.message).toContain('"Product"');
    expect(error.message).toContain('resolveReference');
  });

  // @behaviour GQL-FED-014
  test('throws for an entity reached only through a field, not listed in objects', () => {
    const Review = object({ name: 'Review', schema: z.object({ id: gqlId(z.string()) }), keys: 'id' });

    const error = buildError(() =>
      createSchema({
        federation: true,
        query: { latestReview: query({ output: Review, handler: () => ({ id: 'r1' }) }) },
      })
    );

    expect(error.message).toContain('"Review"');
    expect(error.message).toContain('resolveReference');
  });

  // @behaviour GQL-FED-014
  test('external entities, non-resolvable entities, entities with resolveReference and non-federated schemas still build', async () => {
    const UserStub = object({
      name: 'User',
      external: true,
      keys: 'id',
      externalFields: ['id'],
      fieldTypes: { id: 'ID' },
    });
    const BrandRef = object({
      name: 'Brand',
      schema: z.object({ id: gqlId(z.string()) }),
      keys: [{ fields: 'id', resolvable: false }],
    });
    const Product = object({
      name: 'Product',
      schema: ProductSchema,
      keys: 'id',
      resolveReference: ({ ref }) => ({ id: String(ref.id), sku: `SKU-${String(ref.id)}` }),
    });

    for (const { federation } of FEDERATION) {
      const schema = createSchema({ federation, objects: [UserStub, BrandRef, Product] });

      const entityUnion = schema.getType('_Entity') as Parameters<typeof schema.getPossibleTypes>[0];
      expect(schema.getPossibleTypes(entityUnion).map((t) => t.name)).toEqual(['User', 'Product']);
      const res = await postGraphQL(createGraphQLHandler({ schema }), {
        query: `query($reps: [_Any!]!) { _entities(representations: $reps) {
          __typename ... on User { id } ... on Product { id sku } } }`,
        variables: {
          reps: [
            { __typename: 'User', id: 'u1' },
            { __typename: 'Product', id: 'p1' },
          ],
        },
      });
      expect(res.json).toEqual({
        data: {
          _entities: [
            { __typename: 'User', id: 'u1' },
            { __typename: 'Product', id: 'p1', sku: 'SKU-p1' },
          ],
        },
      });
    }

    // Without federation, `keys` make nothing resolvable, so no resolveReference is needed.
    const Plain = object({ name: 'Product', schema: ProductSchema, keys: 'id' });
    const plain = createSchema({
      objects: [Plain],
      query: { ping: query({ output: z.string(), handler: () => 'pong' }) },
    });
    expect(plain.getType('_Entity')).toBeUndefined();
  });
});

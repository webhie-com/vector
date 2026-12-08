import { describe, expect, it } from 'bun:test';
import { type as arktype } from 'arktype';
import type { RegisteredRouteDefinition } from '../../../src/core/router';
import { generateOpenAPIDocument } from '../../../src/openapi/generator';
import {
  type ComponentRegistry,
  createComponentRegistry,
  downlevelTo30,
  normalizeConvertedSchema,
  sanitizeComponentName,
} from '../../../src/openapi/schema-normalize';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

function normalize(
  schema: Record<string, unknown>,
  overrides: Partial<Parameters<typeof normalizeConvertedSchema>[1]> = {}
) {
  const registry: ComponentRegistry = overrides.registry ?? createComponentRegistry();
  const warnings: string[] = overrides.warnings ?? [];
  const result = normalizeConvertedSchema(schema, {
    registry,
    hint: 'get_users_200',
    target: 'draft-2020-12',
    warnings,
    ...overrides,
  });
  return { result, registry, warnings };
}

describe('ComponentRegistry', () => {
  it('dedupes identical structural content under one name', () => {
    const registry = createComponentRegistry();
    const a = registry.register('User', { type: 'object', properties: { name: { type: 'string' } } });
    const b = registry.register('User', { properties: { name: { type: 'string' } }, type: 'object' });
    expect(a).toBe('User');
    expect(b).toBe('User');
    expect(registry.size()).toBe(1);
  });

  it('suffixes _2/_3 when the same name holds different content', () => {
    const registry = createComponentRegistry();
    expect(registry.register('User', { type: 'object' })).toBe('User');
    expect(registry.register('User', { type: 'string' })).toBe('User_2');
    expect(registry.register('User', { type: 'number' })).toBe('User_3');
    expect(registry.register('User', { type: 'string' })).toBe('User_2');
    expect(Object.keys(registry.getSchemas())).toEqual(['User', 'User_2', 'User_3']);
  });

  it('sanitizes names to ^[A-Za-z0-9._-]+$', () => {
    expect(sanitizeComponentName('my schema!')).toBe('my_schema');
    expect(sanitizeComponentName('a/b:c')).toBe('a_b_c');
    expect(sanitizeComponentName('???')).toBe('schema');
    expect(sanitizeComponentName('User')).toBe('User');
    expect(sanitizeComponentName('user.v2-1')).toBe('user.v2-1');
  });
});

describe('normalizeConvertedSchema: $defs lifting and $ref rewriting', () => {
  it('rewrites #/$defs/X and #/definitions/X to #/components/schemas/<name>', () => {
    const { result, registry } = normalize({
      type: 'object',
      properties: {
        user: { $ref: '#/$defs/User' },
        legacy: { $ref: '#/definitions/User' },
      },
      $defs: {
        User: { type: 'object', properties: { name: { type: 'string' } }, title: 'User' },
      },
    });

    expect(result.properties).toEqual({
      user: { $ref: '#/components/schemas/User' },
      legacy: { $ref: '#/components/schemas/User' },
    });
    expect(registry.getSchemas().User).toBeDefined();
  });

  it('names definitions by $id/id/title, falling back to hint_localName (never bare __schema0)', () => {
    const byId = normalize({
      $defs: { __schema0: { $id: 'User', type: 'object' } },
    });
    expect(byId.registry.getSchemas().User).toBeDefined();

    const byTitle = normalize({
      definitions: { __schema0: { title: 'Pet', type: 'object' } },
    });
    expect(byTitle.registry.getSchemas().Pet).toBeDefined();

    const byHint = normalize({
      $defs: { __schema0: { type: 'object' } },
    });
    expect(byHint.registry.getSchemas().get_users_200___schema0).toBeDefined();
    expect(byHint.registry.getSchemas().__schema0).toBeUndefined();
  });

  it('strips $schema at root and $schema/id/$id on lifted definitions', () => {
    const { result, registry } = normalize({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: { user: { $ref: '#/$defs/User' } },
      $defs: {
        User: { $schema: 'x', id: 'User', $id: 'User', type: 'object' },
      },
    });

    expect(result.$schema).toBeUndefined();
    expect(result.definitions).toBeUndefined();
    expect(result.$defs).toBeUndefined();
    const lifted = registry.getSchemas().User;
    expect(lifted).toBeDefined();
    expect(lifted!.$schema).toBeUndefined();
    expect(lifted!.id).toBeUndefined();
    expect(lifted!.$id).toBeUndefined();
  });

  it('rewrites refs inside lifted definitions too', () => {
    const { registry } = normalize({
      $defs: {
        User: { type: 'object', properties: { pet: { $ref: '#/$defs/Pet' } }, title: 'User' },
        Pet: { type: 'object', title: 'Pet' },
      },
    });

    const user = registry.getSchemas().User;
    expect(user).toBeDefined();
    expect((user!.properties as Record<string, unknown>).pet).toEqual({ $ref: '#/components/schemas/Pet' });
  });

  it('registers root schema under hint when root $ref is "#"', () => {
    const { result, registry } = normalize({
      $ref: '#',
      $defs: { Aux: { type: 'object', title: 'Aux' } },
      type: 'object',
      properties: { name: { type: 'string' } },
    });

    expect(result).toEqual({ $ref: '#/components/schemas/get_users_200' });
    const rootSchema = registry.getSchemas().get_users_200;
    expect(rootSchema).toBeDefined();
    expect((rootSchema!.properties as Record<string, unknown>).name).toEqual({ type: 'string' });
  });

  it('rewrites nested root self-refs (zod lazy) to the hint component', () => {
    const { result, registry } = normalize({
      type: 'object',
      properties: {
        children: { type: 'array', items: { $ref: '#' } },
      },
    });

    expect((result.properties as { children: { items: unknown } }).children.items).toEqual({
      $ref: '#/components/schemas/get_users_200',
    });
    const rootSelfRef = registry.getSchemas().get_users_200;
    expect(rootSelfRef).toBeDefined();
    expect((rootSelfRef!.properties as { children: { items: unknown } }).children.items).toEqual({
      $ref: '#/components/schemas/get_users_200',
    });
  });

  // @behaviour OAS-068
  it('replaces another local $ref by the subschema it points at, the keywords next to the $ref taking precedence', () => {
    for (const target of ['draft-2020-12', 'draft-07', 'openapi-3.0']) {
      const { result, warnings } = normalize(
        {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'A name', minLength: 1 },
            nickname: { $ref: '#/properties/name', description: 'A nickname', maxLength: 8 },
          },
        },
        { target }
      );
      expect({ target, nickname: (result.properties as Record<string, unknown>).nickname }).toEqual({
        target,
        nickname: { type: 'string', description: 'A nickname', minLength: 1, maxLength: 8 },
      });
      expect(warnings).toEqual([]);
    }
  });

  it('decodes ~1/~0 escapes in local ref segments', () => {
    const { result } = normalize({
      properties: { a: { $ref: '#/$defs/escaped~1ref' } },
      $defs: { 'escaped/ref': { type: 'string', title: 'Escaped' } },
    });

    expect((result.properties as Record<string, unknown>).a).toEqual({ $ref: '#/components/schemas/Escaped' });
  });
});

describe('downlevelTo30', () => {
  function level(schema: Record<string, unknown>) {
    const dropped = new Set<string>();
    return { schema: downlevelTo30(schema, dropped) as Record<string, unknown>, dropped };
  }

  it('drops the null branch of anyOf and marks nullable', () => {
    const { schema } = level({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(schema).toEqual({ type: 'string', nullable: true });
  });

  it('drops the null branch of oneOf and marks nullable', () => {
    const { schema } = level({ oneOf: [{ type: 'string' }, { type: 'null' }] });
    expect(schema).toEqual({ type: 'string', nullable: true });
  });

  it('keeps anyOf list minus null when several branches remain', () => {
    const { schema } = level({ anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] });
    expect(schema).toEqual({ anyOf: [{ type: 'string' }, { type: 'number' }], nullable: true });
  });

  it('wraps a single remaining $ref branch into allOf with nullable', () => {
    const { schema } = level({ anyOf: [{ $ref: '#/components/schemas/User' }, { type: 'null' }] });
    expect(schema).toEqual({ allOf: [{ $ref: '#/components/schemas/User' }], nullable: true });
  });

  it('converts type arrays with null to type + nullable', () => {
    const { schema } = level({ type: ['string', 'null'] });
    expect(schema).toEqual({ type: 'string', nullable: true });
  });

  it('converts type arrays without null and multi non-null types', () => {
    expect(level({ type: ['string'] }).schema).toEqual({ type: 'string' });
    expect(level({ type: ['string', 'number'] }).schema).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }],
    });
    expect(level({ type: 'null' }).schema).toEqual({ nullable: true });
  });

  it('converts const to enum', () => {
    const { schema } = level({ type: 'string', const: 'exact' });
    expect(schema).toEqual({ type: 'string', enum: ['exact'] });
  });

  it('converts prefixItems to items + minItems/maxItems', () => {
    const differing = level({ type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }] });
    expect(differing.schema).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      minItems: 2,
      maxItems: 2,
    });

    const equal = level({ type: 'array', prefixItems: [{ type: 'string' }, { type: 'string' }] });
    expect(equal.schema).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 2,
      maxItems: 2,
    });
  });

  it('converts examples to example and numeric exclusive bounds to booleans', () => {
    expect(level({ type: 'string', examples: ['a', 'b'] }).schema).toEqual({ type: 'string', example: 'a' });
    expect(level({ type: 'number', exclusiveMinimum: 5, exclusiveMaximum: 10 }).schema).toEqual({
      type: 'number',
      minimum: 5,
      exclusiveMinimum: true,
      maximum: 10,
      exclusiveMaximum: true,
    });
  });

  it('drops every keyword outside the 3.0 allow-list and reports each one', () => {
    const input: Record<string, unknown> = {
      type: 'object',
      $comment: 'note',
      if: { type: 'string' },
      else: {},
      dependentSchemas: {},
      unevaluatedProperties: false,
      propertyNames: { type: 'string' },
      contains: { type: 'string' },
      'x-kept': { contains: true },
      properties: { nested: { type: 'string', contentEncoding: 'base64', dependentRequired: { a: ['b'] } } },
    };

    const { schema, dropped } = level(input);

    expect(schema).toEqual({
      type: 'object',
      'x-kept': { contains: true },
      properties: { nested: { type: 'string' } },
    });
    expect(dropped).toEqual(
      new Set([
        '$comment',
        'if',
        'else',
        'dependentSchemas',
        'unevaluatedProperties',
        'propertyNames',
        'contains',
        'contentEncoding',
        'dependentRequired',
      ])
    );
  });

  // @behaviour OAS-062
  it('keeps every OpenAPI 3.0.3 Schema Object field as it is, and reports none', () => {
    // Each field of the OpenAPI 3.0.3 Schema Object, with a value valid there.
    const fields: Record<string, unknown> = {
      $ref: '#/components/schemas/Pet',
      title: 'Pet',
      description: 'A pet',
      type: 'string',
      format: 'email',
      default: 'a',
      enum: ['a', 'b'],
      example: 'a',
      multipleOf: 2,
      maximum: 10,
      exclusiveMaximum: true,
      minimum: 1,
      exclusiveMinimum: false,
      maxLength: 20,
      minLength: 1,
      pattern: '^[A-Z]',
      maxItems: 3,
      minItems: 1,
      uniqueItems: true,
      maxProperties: 5,
      minProperties: 1,
      required: ['name'],
      properties: { name: { type: 'string' } },
      additionalProperties: { type: 'string' },
      items: { type: 'string' },
      allOf: [{ type: 'string' }],
      oneOf: [{ type: 'string' }, { type: 'integer' }],
      anyOf: [{ type: 'string' }, { type: 'integer' }],
      not: { type: 'boolean' },
      nullable: true,
      discriminator: { propertyName: 'kind' },
      readOnly: true,
      writeOnly: false,
      deprecated: true,
      xml: { name: 'pet' },
      externalDocs: { url: 'https://example.com/pets' },
    };
    for (const [field, value] of Object.entries(fields)) {
      const { schema, dropped } = level({ [field]: structuredClone(value) });
      expect({ field, schema, dropped: [...dropped] }).toEqual({ field, schema: { [field]: value }, dropped: [] });
    }
  });

  it('recurses into properties, items and combinators', () => {
    const { schema } = level({
      type: 'object',
      properties: {
        a: { const: 1 },
        b: { type: 'array', items: { anyOf: [{ type: 'boolean' }, { type: 'null' }] } },
      },
      anyOf: [{ properties: { c: { const: 'x' } } }],
    });

    expect((schema.properties as any).a).toEqual({ enum: [1] });
    expect((schema.properties as any).b.items).toEqual({ type: 'boolean', nullable: true });
    expect((schema.anyOf as any[])[0].properties.c).toEqual({ enum: ['x'] });
  });
});

describe('normalizeConvertedSchema: openapi-3.0 down-level integration', () => {
  it('down-levels converter output and lifted definitions for 3.0', () => {
    const { result, registry, warnings } = normalize(
      {
        type: 'object',
        properties: { maybe: { anyOf: [{ type: 'string' }, { type: 'null' }] } },
        $defs: { Tuple: { type: 'array', prefixItems: [{ type: 'string' }], title: 'Tuple' } },
      },
      { target: 'openapi-3.0' }
    );

    expect((result.properties as Record<string, unknown>).maybe).toEqual({ type: 'string', nullable: true });
    expect(registry.getSchemas().Tuple).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 1,
      title: 'Tuple',
    });
    expect(warnings).toEqual([]);
  });

  it('pushes one warning per dropped keyword and route, however often it occurs', () => {
    const warnings: string[] = [];
    const schema = {
      type: 'object',
      $comment: 'x',
      properties: { name: { type: 'string', $comment: 'y' } },
      $defs: { Upload: { type: 'string', contentEncoding: 'base64' } },
    };
    normalize(schema, { target: 'openapi-3.0', hint: 'post_thing_input', routePath: '/thing', warnings });
    normalize(schema, { target: 'openapi-3.0', hint: 'post_thing_200', routePath: '/thing', warnings });
    normalize(schema, { target: 'openapi-3.0', hint: 'post_other_200', routePath: '/other', warnings });

    expect(warnings).toEqual([
      '[OpenAPI] /thing: dropped JSON Schema keyword "$comment" (not supported by OpenAPI 3.0).',
      '[OpenAPI] /thing: dropped JSON Schema keyword "contentEncoding" (not supported by OpenAPI 3.0).',
      '[OpenAPI] /other: dropped JSON Schema keyword "$comment" (not supported by OpenAPI 3.0).',
      '[OpenAPI] /other: dropped JSON Schema keyword "contentEncoding" (not supported by OpenAPI 3.0).',
    ]);
  });

  it('names the schema hint when no route is given', () => {
    const { warnings } = normalize(
      { type: 'object', $comment: 'x' },
      { target: 'openapi-3.0', hint: 'post_thing_input' }
    );

    expect(warnings).toEqual([
      '[OpenAPI] post_thing_input: dropped JSON Schema keyword "$comment" (not supported by OpenAPI 3.0).',
    ]);
  });

  it('does not transform map container keys or literal JSON value keywords during downlevelTo30', async () => {
    const dropped = new Set<string>();
    const schema = downlevelTo30(
      {
        type: 'object',
        properties: {
          const: { type: 'string' },
          if: { type: 'boolean' },
          ...(JSON.parse('{"then":{"type":"string"}}') as Record<string, unknown>),
          else: { type: 'string' },
          $comment: { type: 'string' },
          examples: { type: 'array', items: { const: 'x' } },
          exclusiveMinimum: { type: 'number' },
          prefixItems: { type: 'string' },
          contains: { type: 'number' },
        },
        default: {
          const: 'keep-me',
          if: true,
          $comment: 'keep-comment',
          type: ['string', 'null'],
          examples: ['first', 'second'],
          exclusiveMinimum: 5,
        },
        example: {
          const: 'keep-example',
          if: false,
          exclusiveMaximum: 9,
        },
        enum: [{ const: 'enum-val', if: true }],
      },
      dropped
    ) as Record<string, any>;

    expect(dropped).toEqual(new Set());
    expect(schema.properties.const).toEqual({ type: 'string' });
    expect(schema.properties.if).toEqual({ type: 'boolean' });
    expect(schema.properties.then).toEqual({ type: 'string' });
    expect(schema.properties.else).toEqual({ type: 'string' });
    expect(schema.properties.$comment).toEqual({ type: 'string' });
    expect(schema.properties.examples).toEqual({ type: 'array', items: { enum: ['x'] } });
    expect(schema.properties.exclusiveMinimum).toEqual({ type: 'number' });
    expect(schema.properties.prefixItems).toEqual({ type: 'string' });
    expect(schema.properties.contains).toEqual({ type: 'number' });
    expect(schema.properties.enum).toBeUndefined();
    expect(schema.default).toEqual({
      const: 'keep-me',
      if: true,
      $comment: 'keep-comment',
      type: ['string', 'null'],
      examples: ['first', 'second'],
      exclusiveMinimum: 5,
    });
    expect(schema.example).toEqual({
      const: 'keep-example',
      if: false,
      exclusiveMaximum: 9,
    });
    expect(schema.enum).toEqual([{ const: 'enum-val', if: true }]);

    // Also verify examples -> example preserves literal object values untouched. Nested schema maps
    // that OpenAPI 3.0 lacks (patternProperties, $defs, definitions) are dropped whole and reported.
    const mapDropped = new Set<string>();
    const withMaps = downlevelTo30(
      {
        type: 'object',
        examples: [{ const: 'sample', if: true }],
        patternProperties: { const: { const: 'v' }, if: { type: ['string', 'null'] } },
        $defs: { const: { type: 'string' } },
        definitions: { examples: { const: 42 } },
      },
      mapDropped
    ) as Record<string, any>;

    expect(mapDropped).toEqual(new Set(['patternProperties', '$defs', 'definitions']));
    expect(withMaps).toEqual({ type: 'object', example: { const: 'sample', if: true } });

    // Validate resulting schema inside a real OAS 3.0.3 document.
    await assertValidOpenAPIDocument({
      openapi: '3.0.3',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/props': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema } },
              },
            },
          },
        },
      },
    });
  });

  it('downlevels lifted nullable anyOf/oneOf branches so const, type[], prefixItems, and dropped keywords never leak', async () => {
    const dropped = new Set<string>();
    const constNullable = downlevelTo30({ anyOf: [{ const: 'active' }, { type: 'null' }] }, dropped);
    expect(constNullable).toEqual({ enum: ['active'], nullable: true });

    const multiTypeNullable = downlevelTo30({ oneOf: [{ type: ['string', 'number'] }, { type: 'null' }] }, dropped);
    expect(multiTypeNullable).toEqual({
      anyOf: [{ type: 'string' }, { type: 'number' }],
      nullable: true,
    });

    const tupleNullable = downlevelTo30(
      {
        anyOf: [
          {
            type: 'array',
            prefixItems: [{ type: 'string' }],
            $comment: 'drop-me',
            examples: [['a']],
          },
          { type: 'null' },
        ],
      },
      dropped
    );
    expect(tupleNullable).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 1,
      maxItems: 1,
      example: ['a'],
      nullable: true,
    });
    expect(dropped).toEqual(new Set(['$comment']));

    // End-to-end ArkType nullable literal validates cleanly as OpenAPI 3.0.3.
    const arkSchema = arktype({ status: '"active" | null' });
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/ark-nullable-const',
        options: {
          method: 'GET',
          path: '/ark-nullable-const',
          expose: true,
          schema: { output: { 200: arkSchema as any } },
        },
      },
    ];
    const generated = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(generated.document);
    assertOpenAPISemantics(generated.document);
    const statusProp = (generated.document.paths as any)['/ark-nullable-const'].get.responses['200'].content[
      'application/json'
    ].schema.properties.status;
    expect(statusProp).toEqual({ enum: ['active'], nullable: true });
  });

  it('downlevels Draft-07 tuple items arrays, additionalItems, and empty prefixItems/items cleanly for OAS 3.0.3', async () => {
    const closedHetero = downlevelTo30({
      type: 'array',
      items: [{ type: 'string' }, { type: 'number' }],
      additionalItems: false,
    }) as Record<string, unknown>;
    expect(closedHetero).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      minItems: 2,
      maxItems: 2,
    });

    const closedHomo = downlevelTo30({
      type: 'array',
      items: [{ type: 'string' }, { type: 'string' }],
      additionalItems: false,
    }) as Record<string, unknown>;
    expect(closedHomo).toEqual({
      type: 'array',
      items: { type: 'string' },
      minItems: 2,
      maxItems: 2,
    });

    const optionalTail = downlevelTo30({
      type: 'array',
      minItems: 1,
      items: [{ type: 'string' }, { type: 'number' }],
      additionalItems: false,
    }) as Record<string, unknown>;
    expect(optionalTail).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      minItems: 1,
      maxItems: 2,
    });

    const restSchema = downlevelTo30({
      type: 'array',
      minItems: 1,
      items: [{ type: 'string' }],
      additionalItems: { const: 'extra' },
    }) as Record<string, unknown>;
    expect(restSchema).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { enum: ['extra'] }] },
      minItems: 1,
    });

    const emptyPrefix = downlevelTo30({ type: 'array', prefixItems: [] }) as Record<string, unknown>;
    expect(emptyPrefix).toEqual({
      type: 'array',
      items: {},
      minItems: 0,
      maxItems: 0,
    });

    const emptyDraft07 = downlevelTo30({
      type: 'array',
      items: [],
      additionalItems: false,
    }) as Record<string, unknown>;
    expect(emptyDraft07).toEqual({
      type: 'array',
      items: {},
      minItems: 0,
      maxItems: 0,
    });

    const restPrefix2020 = downlevelTo30({
      type: 'array',
      prefixItems: [{ type: 'string' }, { type: 'number' }],
      items: { type: 'boolean' },
    }) as Record<string, unknown>;
    expect(restPrefix2020).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] },
      minItems: 2,
    });

    // Validate ArkType Draft-07 tuples + rest tuples in a real OAS 3.0.3 doc.
    const routes: RegisteredRouteDefinition[] = [
      {
        method: 'GET',
        path: '/ark-tuples',
        options: {
          method: 'GET',
          path: '/ark-tuples',
          expose: true,
          schema: {
            output: {
              200: arktype({
                pair: ['string', 'number'],
                rest: ['string', '...', 'number[]'],
              }) as any,
            },
          },
        },
      },
    ];
    const generated = generateOpenAPIDocument(routes, { target: 'openapi-3.0' });
    await assertValidOpenAPIDocument(generated.document);
    assertOpenAPISemantics(generated.document);
    const props = (generated.document.paths as any)['/ark-tuples'].get.responses['200'].content['application/json']
      .schema.properties;
    expect(props.pair).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      minItems: 2,
      maxItems: 2,
    });
    expect(props.rest).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      minItems: 1,
    });
  });

  it('deletes anyOf/oneOf when all branches are null, keeping nullable: true', async () => {
    const allNullAny = downlevelTo30({ anyOf: [{ type: 'null' }] }) as Record<string, unknown>;
    expect(allNullAny).toEqual({ nullable: true });
    expect('anyOf' in allNullAny).toBe(false);

    const allNullOne = downlevelTo30({ oneOf: [{ type: 'null' }, { type: 'null' }] }) as Record<string, unknown>;
    expect(allNullOne).toEqual({ nullable: true });
    expect('oneOf' in allNullOne).toBe(false);

    await assertValidOpenAPIDocument({
      openapi: '3.0.3',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/null-only': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema: allNullAny } },
              },
            },
          },
        },
      },
    });
  });

  it('reconciles numeric exclusiveMinimum/exclusiveMaximum with existing minimum/maximum bounds', () => {
    // exclusiveMinimum (val > N) vs minimum (val >= M)
    expect(downlevelTo30({ type: 'number', minimum: 5, exclusiveMinimum: 10 })).toEqual({
      type: 'number',
      minimum: 10,
      exclusiveMinimum: true,
    });
    expect(downlevelTo30({ type: 'number', minimum: 5, exclusiveMinimum: 5 })).toEqual({
      type: 'number',
      minimum: 5,
      exclusiveMinimum: true,
    });
    expect(downlevelTo30({ type: 'number', minimum: 10, exclusiveMinimum: 5 })).toEqual({
      type: 'number',
      minimum: 10,
    });

    // exclusiveMaximum (val < N) vs maximum (val <= M)
    expect(downlevelTo30({ type: 'number', maximum: 10, exclusiveMaximum: 5 })).toEqual({
      type: 'number',
      maximum: 5,
      exclusiveMaximum: true,
    });
    expect(downlevelTo30({ type: 'number', maximum: 10, exclusiveMaximum: 10 })).toEqual({
      type: 'number',
      maximum: 10,
      exclusiveMaximum: true,
    });
    expect(downlevelTo30({ type: 'number', maximum: 5, exclusiveMaximum: 10 })).toEqual({
      type: 'number',
      maximum: 5,
    });
  });

  it('rewrites mutual recursion ($defs -> "#") by creating a root component in both 3.1 and 3.0', async () => {
    const rawMutual = {
      type: 'object',
      properties: {
        child: { $ref: '#/$defs/Node' },
      },
      $defs: {
        Node: {
          title: 'Node',
          type: 'object',
          properties: {
            parent: { $ref: '#' },
          },
        },
      },
    };

    const { result, registry } = normalize(rawMutual, { hint: 'get_tree_200', target: 'openapi-3.0' });
    const schemas = registry.getSchemas();

    expect(schemas.get_tree_200).toBeDefined();
    expect(schemas.Node).toBeDefined();
    expect((schemas.Node!.properties as any).parent).toEqual({ $ref: '#/components/schemas/get_tree_200' });
    expect((schemas.get_tree_200!.properties as any).child).toEqual({ $ref: '#/components/schemas/Node' });
    expect((result.properties as any).child).toEqual({ $ref: '#/components/schemas/Node' });

    await assertValidOpenAPIDocument({
      openapi: '3.0.3',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/tree': {
          get: {
            responses: {
              '200': {
                description: 'OK',
                content: { 'application/json': { schema: result } },
              },
            },
          },
        },
      },
      components: { schemas },
    });
  });

  it('prevents ComponentRegistry hash corruption when two routes define same-named $id pointing to different local $defs', async () => {
    const registry = createComponentRegistry();
    const warnings: string[] = [];

    const route1 = normalizeConvertedSchema(
      {
        $ref: '#/$defs/User',
        $defs: {
          User: {
            $id: 'User',
            type: 'object',
            properties: {
              addr: { $ref: '#/$defs/Addr' },
            },
          },
          Addr: {
            $id: 'Addr',
            type: 'object',
            properties: {
              street: { type: 'string' },
            },
          },
        },
      },
      { registry, hint: 'route1_200', target: 'openapi-3.0', warnings }
    );

    const route2 = normalizeConvertedSchema(
      {
        $ref: '#/$defs/User',
        $defs: {
          User: {
            $id: 'User',
            type: 'object',
            properties: {
              addr: { $ref: '#/$defs/Addr' },
            },
          },
          Addr: {
            $id: 'Addr',
            type: 'object',
            properties: {
              zip: { type: 'number' },
            },
          },
        },
      },
      { registry, hint: 'route2_200', target: 'openapi-3.0', warnings }
    );

    const schemas = registry.getSchemas();
    expect(route1).toEqual({ $ref: '#/components/schemas/User' });
    expect(route2).toEqual({ $ref: '#/components/schemas/User_2' });
    expect((schemas.User!.properties as any).addr).toEqual({ $ref: '#/components/schemas/Addr' });
    expect((schemas.User_2!.properties as any).addr).toEqual({ $ref: '#/components/schemas/Addr_2' });
    expect((schemas.Addr!.properties as any).street).toEqual({ type: 'string' });
    expect((schemas.Addr_2!.properties as any).zip).toEqual({ type: 'number' });

    await assertValidOpenAPIDocument({
      openapi: '3.0.3',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/r1': {
          get: { responses: { '200': { description: 'OK', content: { 'application/json': { schema: route1 } } } } },
        },
        '/r2': {
          get: { responses: { '200': { description: 'OK', content: { 'application/json': { schema: route2 } } } } },
        },
      },
      components: { schemas },
    });
  });

  it('handles cyclic same-named components cleanly: isolates differing cycles and dedupes identical cycles', async () => {
    const registry = createComponentRegistry();
    const warnings: string[] = [];

    const makeCyclic = (field: string, fieldType: string) => ({
      $ref: '#/$defs/User',
      $defs: {
        User: {
          $id: 'User',
          type: 'object',
          properties: {
            addr: { $ref: '#/$defs/Addr' },
          },
        },
        Addr: {
          $id: 'Addr',
          type: 'object',
          properties: {
            owner: { $ref: '#/$defs/User' },
            [field]: { type: fieldType },
          },
        },
      },
    });

    const first = normalizeConvertedSchema(makeCyclic('street', 'string'), {
      registry,
      hint: 'r1',
      target: 'openapi-3.0',
      warnings,
    });
    const duplicate = normalizeConvertedSchema(makeCyclic('street', 'string'), {
      registry,
      hint: 'r2',
      target: 'openapi-3.0',
      warnings,
    });
    const distinct = normalizeConvertedSchema(makeCyclic('zip', 'number'), {
      registry,
      hint: 'r3',
      target: 'openapi-3.0',
      warnings,
    });

    expect(first).toEqual({ $ref: '#/components/schemas/User' });
    expect(duplicate).toEqual({ $ref: '#/components/schemas/User' });
    expect(distinct).toEqual({ $ref: '#/components/schemas/User_2' });

    const schemas = registry.getSchemas();
    expect(Object.keys(schemas).sort()).toEqual(['Addr', 'Addr_2', 'User', 'User_2']);
    expect((schemas.Addr!.properties as any).owner).toEqual({ $ref: '#/components/schemas/User' });
    expect((schemas.Addr_2!.properties as any).owner).toEqual({ $ref: '#/components/schemas/User_2' });
    expect((schemas.User_2!.properties as any).addr).toEqual({ $ref: '#/components/schemas/Addr_2' });

    await assertValidOpenAPIDocument({
      openapi: '3.0.3',
      info: { title: 'Test', version: '1.0.0' },
      paths: {
        '/r1': {
          get: { responses: { '200': { description: 'OK', content: { 'application/json': { schema: first } } } } },
        },
        '/r3': {
          get: { responses: { '200': { description: 'OK', content: { 'application/json': { schema: distinct } } } } },
        },
      },
      components: { schemas },
    });
  });

  it('provides O(1) ComponentRegistry.get() and avoids getSchemas() during cyclic normalization (VEC-84)', () => {
    const registry = createComponentRegistry();
    const warnings: string[] = [];

    expect(registry.get('Missing')).toBeUndefined();
    const name = registry.register('Item', { type: 'object', properties: { id: { type: 'string' } } });
    expect(name).toBe('Item');
    expect(registry.get('Item')).toEqual({ type: 'object', properties: { id: { type: 'string' } } });

    let getSchemasCalls = 0;
    const trackedRegistry: ComponentRegistry = {
      register: (n, s) => registry.register(n, s),
      get: (n) => registry.get(n),
      size: () => registry.size(),
      getSchemas: () => {
        getSchemasCalls += 1;
        return registry.getSchemas();
      },
    };

    const cyclic = {
      $ref: '#/$defs/Node',
      $defs: {
        Node: {
          $id: 'Node',
          type: 'object',
          properties: {
            next: { $ref: '#/$defs/Node' },
          },
        },
      },
    };

    const first = normalizeConvertedSchema(cyclic, {
      registry: trackedRegistry,
      hint: 'tree',
      target: 'openapi-3.0',
      warnings,
    });
    const second = normalizeConvertedSchema(cyclic, {
      registry: trackedRegistry,
      hint: 'tree2',
      target: 'openapi-3.0',
      warnings,
    });

    expect(first).toEqual({ $ref: '#/components/schemas/Node' });
    expect(second).toEqual({ $ref: '#/components/schemas/Node' });
    expect(getSchemasCalls).toBe(0);
  });
});

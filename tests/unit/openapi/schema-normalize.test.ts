import { describe, expect, it } from 'bun:test';
import {
  type ComponentRegistry,
  createComponentRegistry,
  downlevelTo30,
  normalizeConvertedSchema,
  sanitizeComponentName,
} from '../../../src/openapi/schema-normalize';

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
    const dropped = { current: false };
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

  it('drops 3.1-only keywords and reports the drop flag once', () => {
    const input: Record<string, unknown> = {
      type: 'object',
      $comment: 'note',
      if: { type: 'string' },
      else: {},
      dependentSchemas: {},
      unevaluatedProperties: false,
      propertyNames: { type: 'string' },
      contains: { type: 'string' },
      properties: { nested: { contains: { type: 'number' } } },
    };

    const { schema, dropped } = level(input);

    for (const keyword of [
      '$comment',
      'if',
      'then',
      'else',
      'dependentSchemas',
      'unevaluatedProperties',
      'propertyNames',
      'contains',
    ]) {
      expect(keyword in schema).toBe(false);
    }
    expect(dropped.current).toBe(true);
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

  it('pushes a single warning per schema when 3.1-only keywords are dropped', () => {
    const { warnings } = normalize(
      {
        type: 'object',
        $comment: 'x',
        properties: { name: { type: 'string' } },
      },
      { target: 'openapi-3.0', hint: 'post_thing_input' }
    );

    expect(warnings.length).toBe(1);
    expect(warnings[0]).toContain('post_thing_input');
    expect(warnings[0]).toContain('dropped JSON Schema keywords unsupported by OpenAPI 3.0');
  });
});

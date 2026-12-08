// Unit tests for how the docs UI describes schemas: the type label shown next to a field, the
// constraint chips, the child rows for array items and oneOf/anyOf variants, the Try-it request
// body prefill and whether an operation gets a body editor at all, and the order of the Response
// Schemas section. Each covers the schema forms OpenAPI 3.0 and 3.1 documents use (type arrays,
// `nullable`, `$ref`, `allOf`/`oneOf`/`anyOf`, schemas without `type`). Apart from the Response Schemas
// section (OAS-057) the docs describe none of this, but readers of the docs page see it; each group's
// "Not in the spec" line names the part it covers.
import { describe, expect, test } from 'bun:test';
import {
  buildRequiredBodyPrefill,
  buildSchemaChildren,
  buildSchemaExtra,
  getSchemaTypeLabel,
  hasMeaningfulRequestBodySchema,
  renderResponseSchemasHtml,
  resolveSchemaRef,
  type SchemaObject,
  schemaDefaultValue,
} from '../../../src/openapi/ui/lib';

const components: Record<string, SchemaObject> = {
  Pet: { title: 'A pet', type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  Tag: { type: 'string' },
  Node: { type: 'object', properties: { next: { $ref: '#/components/schemas/Node' } } },
};

// Not in the spec: the type shown beside each field on the docs page.
describe('docs UI schema type labels', () => {
  test.each<[string, SchemaObject, string]>([
    ['a type array', { type: ['string', 'integer'] }, 'string | integer'],
    ['a nullable type array', { type: ['string', 'null'] }, 'string | null'],
    ['properties without a type', { properties: { a: { type: 'string' } } }, 'object'],
    ['items without a type', { items: { type: 'string' } }, 'array'],
    ['a single allOf branch', { allOf: [{ $ref: '#/components/schemas/Tag' }] }, 'string'],
    ['several allOf branches', { allOf: [{ type: 'object' }, { $ref: '#/components/schemas/Pet' }] }, 'allOf'],
    ['a nullable oneOf', { oneOf: [{ type: 'integer' }, { type: 'null' }] }, 'integer | null'],
    ['a oneOf of several types', { oneOf: [{ type: 'integer' }, { type: 'string' }] }, 'oneOf'],
    ['an anyOf of several types', { anyOf: [{ type: 'integer' }, { type: 'string' }] }, 'anyOf'],
    ['no type information', { description: 'anything' }, 'unknown'],
    ['nothing but nullable', { nullable: true }, 'unknown | null'],
    ['a $ref outside components', { $ref: '#/definitions/Pet' }, 'unknown'],
    ['a $ref with bad percent-encoding', { $ref: '#/components/schemas/%E0%A4%A' }, 'unknown'],
  ])('%s', (_label, schema, expected) => {
    expect(getSchemaTypeLabel(schema, components)).toBe(expected);
  });

  test('a $ref that cannot be followed resolves to itself, and a missing schema to an empty one', () => {
    const schema = { $ref: '#/definitions/Pet', description: 'kept' };
    expect(resolveSchemaRef(schema, components)).toEqual(schema);
    // A parameter described by `content` has no `schema`.
    expect(resolveSchemaRef(undefined, components)).toEqual({});
  });
});

// Not in the spec: the constraint chips shown beside each field on the docs page.
describe('docs UI constraint chips', () => {
  test('every numeric, length and item-count bound gets a chip, including through a nullable wrapper', () => {
    const bounds = {
      exclusiveMinimum: 0,
      exclusiveMaximum: 10,
      minLength: 2,
      maxLength: 8,
      minItems: 1,
      maxItems: 3,
    };
    const direct = buildSchemaExtra(bounds, components);
    for (const chip of ['&gt;0', '&lt;10', 'minLen: 2', 'maxLen: 8', 'minItems: 1', 'maxItems: 3']) {
      expect(direct).toContain(chip);
    }
    const wrapped = buildSchemaExtra({ anyOf: [{ ...bounds, type: 'string' }, { type: 'null' }] }, components);
    expect(wrapped).toBe(direct);
  });
});

// Not in the spec: the nested rows the docs page shows for array items and variants.
describe('docs UI child rows for array items and variants', () => {
  const names = (schema: SchemaObject) => buildSchemaChildren(schema, components).map((child) => child.name);

  test.each<[string, SchemaObject, string[]]>([
    ['items with a title', { type: 'array', items: { title: 'Line item', type: 'object' } }, ['Line item']],
    ['items given by $ref', { type: 'array', items: { $ref: '#/components/schemas/Pet' } }, ['Pet']],
    ['items with only a type', { type: 'array', items: { type: 'integer' } }, ['integer']],
    ['items without a type', { type: 'array', items: { description: 'anything' } }, ['type']],
    [
      'array-typed properties',
      {
        type: 'object',
        properties: { tags: { type: ['array', 'null'], items: { type: 'string' } }, n: { type: 'number' } },
      },
      ['tags[]', 'n'],
    ],
    [
      'oneOf variants named by title, by $ref, or by position',
      {
        oneOf: [
          { title: 'By title', type: 'object' },
          { $ref: '#/components/schemas/Tag' },
          { allOf: [{ $ref: '#/components/schemas/Pet' }] },
          { type: 'string' },
        ],
      },
      ['By title', 'Tag', 'Option 3', 'Option 4'],
    ],
    ['anyOf variants by position', { anyOf: [{ type: 'string' }, { type: 'number' }] }, ['Variant 1', 'Variant 2']],
    [
      'a property redefined by a later allOf branch',
      {
        allOf: [
          { type: 'object', properties: { id: { type: 'string' } } },
          { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
        ],
      },
      ['id'],
    ],
    [
      'a recursive allOf branch next to others',
      { allOf: [{ $ref: '#/components/schemas/Node' }, { type: 'object', properties: { extra: { type: 'string' } } }] },
      ['next', 'extra'],
    ],
  ])('%s', (_label, schema, expected) => {
    expect(names(schema)).toEqual(expected);
  });
});

// Not in the spec: the request body the Try-it panel starts from.
describe('docs UI request body prefill', () => {
  test.each<[string, SchemaObject, unknown]>([
    ['a string', { type: 'string' }, ''],
    ['a number', { type: 'number' }, 0],
    ['an integer', { type: 'integer' }, 0],
    ['a boolean', { type: 'boolean' }, false],
    ['an array', { type: 'array', items: { type: 'string' } }, []],
    ['a nullable type array', { type: ['null', 'integer'] }, 0],
    ['a type array of only null', { type: ['null'] }, null],
    ['properties without a type', { properties: { a: { type: 'string' } }, required: ['a'] }, { a: '' }],
    ['required names without properties', { required: ['a'] }, { a: null }],
    ['items without a type', { items: { type: 'string' } }, []],
    ['an unknown type', { type: 'file' }, null],
    ['no type information', {}, null],
    ['a default', { type: 'integer', default: 7 }, 7],
    ['an enum', { enum: ['b', 'a'] }, 'b'],
    ['a oneOf with a null branch first', { oneOf: [{ type: 'null' }, { type: 'boolean' }] }, false],
    [
      'allOf object branches with defaults, examples and required fields',
      {
        allOf: [
          { type: 'object', default: { a: 1 } },
          { example: { b: 2 } },
          { $ref: '#/components/schemas/Pet' },
          { required: ['missing'] },
        ],
      },
      { a: 1, b: 2, name: '', missing: null },
    ],
    ['allOf branches that are not objects', { allOf: [{ description: 'x' }, { type: 'integer' }] }, 0],
    ['allOf branches without any value', { allOf: [{ description: 'x' }, { type: 'file' }] }, null],
  ])('%s', (_label, schema, expected) => {
    expect(schemaDefaultValue(schema, components)).toEqual(expected);
  });

  test('the prefill text is empty when the body has no required fields', () => {
    expect(buildRequiredBodyPrefill({ type: 'object', properties: { a: { type: 'string' } } }, components)).toBe('');
    expect(buildRequiredBodyPrefill({ $ref: '#/components/schemas/Pet' }, components)).toBe('{\n  "name": ""\n}');
  });
});

// Not in the spec: whether the Try-it panel offers a request body editor.
describe('docs UI request body editor', () => {
  test.each<[string, SchemaObject, boolean]>([
    ['an empty object', { type: 'object' }, false],
    ['an object with properties', { type: 'object', properties: { a: {} } }, true],
    ['a primitive', { type: 'string' }, true],
    ['a type array with a primitive', { type: ['object', 'null'] }, true],
    ['a type array of only object', { type: ['object'] }, false],
    ['a oneOf with a meaningful branch', { oneOf: [{ type: 'object' }, { type: 'string' }] }, true],
    ['a oneOf of empty objects', { oneOf: [{ type: 'object' }, { type: 'object' }] }, false],
    ['an anyOf with a meaningful branch', { anyOf: [{ type: 'object' }, { $ref: '#/components/schemas/Pet' }] }, true],
    ['an anyOf of empty objects', { anyOf: [{ type: 'object' }] }, false],
    ['no type information', { description: 'x' }, false],
  ])('%s', (_label, schema, expected) => {
    expect(hasMeaningfulRequestBodySchema(schema, components)).toBe(expected);
  });
});

describe('docs UI response schemas', () => {
  // @behaviour OAS-057
  test('responses are listed by numeric status first, then ranges and default, with optional descriptions', () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const content = { 'application/json': { schema } };
    const html = renderResponseSchemasHtml(
      {
        default: { description: 'Anything else', content },
        '404': { content },
        '4XX': { description: 'Client errors', content },
        '200': { description: 'Found', content },
        '201': { description: '  ', content },
      },
      components
    );
    const order = [...html.matchAll(/Status ([^ <]+)/g)].map((match) => match[1]);
    expect(order).toEqual(['200', '201', '404', '4XX', 'default']);
    expect(html).toContain('— Found');
    expect(html).toContain('— Client errors');
    expect(html.match(/—/g)).toHaveLength(3);
  });
});

// Property test for VEC-100 (audit OAS-2): whatever JSON Schema a converter returns, the `openapi-3.0`
// document keeps only OpenAPI 3.0.3 Schema Object fields, so it validates, and every keyword it drops
// is named in a warning.
import { describe, expect, test } from 'bun:test';
import { Validator } from '@seriousme/openapi-schema-validator';
import * as fc from 'fast-check';
import type { RegisteredRouteDefinition } from '../../src/core/router';
import { generateOpenAPIDocument } from '../../src/openapi/generator';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../src/types';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

type Json = Record<string, unknown>;

/** JSON Schema keywords the OpenAPI 3.0.3 Schema Object does not define, with a sample value each. */
const NON_30_KEYWORDS = new Map<string, unknown>([
  ['$schema', 'https://json-schema.org/draft/2020-12/schema'],
  ['$id', 'https://example.com/schemas/nested'],
  ['$anchor', 'node'],
  ['$dynamicAnchor', 'node'],
  ['$dynamicRef', '#node'],
  ['$recursiveAnchor', true],
  ['$recursiveRef', '#'],
  ['$vocabulary', { 'https://json-schema.org/draft/2020-12/vocab/core': true }],
  ['$comment', 'note'],
  ['$defs', { Inner: { type: 'string' } }],
  ['definitions', { Inner: { type: 'string' } }],
  ['if', { required: ['a'] }],
  ['then', { required: ['b'] }],
  ['else', { required: ['c'] }],
  ['dependentSchemas', { a: { required: ['b'] } }],
  ['dependencies', { a: ['b'] }],
  ['contains', { type: 'string' }],
  ['minContains', 1],
  ['maxContains', 3],
  ['patternProperties', { '^x_': { type: 'string' } }],
  ['propertyNames', { pattern: '^[a-z]+$' }],
  ['unevaluatedItems', false],
  ['unevaluatedProperties', false],
  ['dependentRequired', { a: ['b'] }],
  ['contentEncoding', 'base64'],
  ['contentMediaType', 'image/png'],
  ['contentSchema', { type: 'object' }],
  ['someFutureKeyword', 1],
]);

/** Consumed at the converter-output root ($defs lifted to components, ids stripped): not a drop there. */
const ROOT_METADATA = new Set(['$schema', '$id', '$defs', 'definitions']);

/** Schema trees with OpenAPI 3.0 structure and up to three non-3.0 keywords on any node. */
const { schema } = fc.letrec<{ schema: Json }>((tie) => ({
  schema: fc
    .tuple(
      fc.oneof(
        { depthSize: 'small', withCrossShrink: true },
        fc.constantFrom<Json>(
          {},
          { type: 'string', minLength: 1 },
          { type: 'integer', minimum: 0 },
          { type: 'boolean' }
        ),
        fc
          .dictionary(fc.constantFrom('a', 'b', 'c'), tie('schema'), { maxKeys: 3 })
          .map((properties) => ({ type: 'object', properties })),
        tie('schema').map((items) => ({ type: 'array', items })),
        tie('schema').map((additionalProperties) => ({ type: 'object', additionalProperties })),
        tie('schema').map((not) => ({ not })),
        fc
          .tuple(fc.constantFrom('allOf', 'anyOf', 'oneOf'), fc.array(tie('schema'), { minLength: 1, maxLength: 3 }))
          .map(([combinator, branches]) => ({ [combinator]: branches }))
      ),
      fc.subarray([...NON_30_KEYWORDS.keys()], { maxLength: 3 })
    )
    .map(([shape, keywords]) => ({
      ...shape,
      ...Object.fromEntries(keywords.map((keyword) => [keyword, structuredClone(NON_30_KEYWORDS.get(keyword))])),
    })),
}));

/** The non-3.0 keywords used anywhere in a generated tree (walking only the structure built above). */
function keywordsIn(node: Json, isRoot: boolean, out = new Set<string>()): Set<string> {
  for (const key of Object.keys(node)) {
    if (NON_30_KEYWORDS.has(key) && !(isRoot && ROOT_METADATA.has(key))) out.add(key);
  }
  const children = [
    ...Object.values((node.properties ?? {}) as Record<string, Json>),
    ...[node.items, node.additionalProperties, node.not].filter((child): child is Json => !!child),
    ...((node.allOf ?? node.anyOf ?? node.oneOf ?? []) as Json[]),
  ];
  for (const child of children) keywordsIn(child, false, out);
  return out;
}

function routeReturning(jsonSchema: Json): RegisteredRouteDefinition {
  const output: StandardSchemaV1 & StandardJSONSchemaV1 = {
    '~standard': {
      version: 1,
      vendor: 'prop',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => structuredClone(jsonSchema), output: () => structuredClone(jsonSchema) },
    },
  };
  return {
    method: 'GET',
    path: '/generated',
    options: { method: 'GET', path: '/generated', expose: true, schema: { output: { 200: output } } },
  };
}

const DROPPED_KEYWORD = /dropped JSON Schema keyword "([^"]+)"/;

// One validator for every run: it compiles the OpenAPI 3.0 meta-schema once (a fresh one per run
// spends most of the time compiling).
const validator = new Validator();

describe('openapi-3.0 downlevel over generated schemas', () => {
  // @behaviour OAS-062
  test('the document validates as 3.0.3 and each dropped keyword is reported once', async () => {
    await fc.assert(
      fc.asyncProperty(schema, async (jsonSchema) => {
        const { document, warnings } = generateOpenAPIDocument([routeReturning(jsonSchema)], {
          target: 'openapi-3.0',
        });

        const result = await validator.validate(document);
        expect(result.errors).toBeUndefined();
        expect(result.valid).toBe(true);
        const reported = warnings.flatMap((warning) => DROPPED_KEYWORD.exec(warning)?.[1] ?? []);
        expect(reported.sort()).toEqual([...keywordsIn(jsonSchema, true)].sort());
      }),
      { numRuns }
    );
  });
});

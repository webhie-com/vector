// Property tests for VEC-105 (audit OAS-4, OAS-5, OAS-7) over generated routes and schemas:
// - any method that is not an OpenAPI Path Item field is skipped with a warning, and the document validates;
// - two routes whose paths differ only in parameter names or a trailing slash are reported as equivalent
//   (as breaking an OpenAPI rule only when parameter names differ), and a second route converting to the
//   same path and method warns and replaces the first in the document;
// - a local `$ref` to any node of the converter output is replaced by that node, and one to nothing
//   (or back into itself) becomes `{}` with a warning.
// Each document is validated as OpenAPI 3.0.3 and 3.1.0.
import { describe, expect, test } from 'bun:test';
import { Validator } from '@seriousme/openapi-schema-validator';
import * as fc from 'fast-check';
import type { RegisteredRouteDefinition } from '../../src/core/router';
import { generateOpenAPIDocument } from '../../src/openapi/generator';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../src/types';
import { collectLocalRefs, resolveJsonPointer } from '../helpers/openapi-assert';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

type Json = Record<string, any>;

const TARGETS = ['openapi-3.0', 'draft-2020-12'] as const;
const PATH_ITEM_METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

// One validator per target for every run: compiling the meta-schema dominates a fresh validator.
const validators = new Map(TARGETS.map((target) => [target, new Validator()]));

async function expectValid(target: (typeof TARGETS)[number], document: Json): Promise<void> {
  const result = await validators.get(target)!.validate(document);
  expect(result.errors).toBeUndefined();
  expect(result.valid).toBe(true);
  for (const { ref } of collectLocalRefs(document)) {
    expect(() => resolveJsonPointer(document, ref)).not.toThrow();
  }
}

function routeDef(method: string, path: string, options: Json = {}): RegisteredRouteDefinition {
  return { method, path, options: { method, path, expose: true, ...options } };
}

function schemaRoute(jsonSchema: Json): RegisteredRouteDefinition {
  const output: StandardSchemaV1 & StandardJSONSchemaV1 = {
    '~standard': {
      version: 1,
      vendor: 'prop',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => structuredClone(jsonSchema), output: () => structuredClone(jsonSchema) },
    },
  };
  return routeDef('GET', '/generated', { schema: { output: { 200: output } } });
}

/** Path shapes: 1-4 segments, each a fixed static word or a parameter (named per route below). */
const shape = fc.array(fc.constantFrom('users', 'v1', 'files', 'param', 'param'), { minLength: 1, maxLength: 4 });
const paramName = fc.constantFrom('id', 'userId', 'name', 'x', 'key_2');

const routePath = (segments: readonly string[], names: readonly string[], trailingSlash: boolean) =>
  `/${segments.map((segment, index) => (segment === 'param' ? `:${names[index]}` : segment)).join('/')}${trailingSlash ? '/' : ''}`;

const toOpenAPIPath = (path: string) => path.replace(/:(\w+)/g, '{$1}');

/** Schema trees of objects, arrays, `anyOf`s and leaves; property names include characters JSON Pointer escapes. */
const key = fc.constantFrom('a', 'b', 'a/b', 'c~d', 'e f');
const { node } = fc.letrec<{ node: Json }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.constantFrom<Json>({ type: 'string', minLength: 1 }, { type: 'integer', minimum: 0 }, { type: 'boolean' }),
    fc.dictionary(key, tie('node'), { minKeys: 1, maxKeys: 3 }).map((properties) => ({ type: 'object', properties })),
    tie('node').map((items) => ({ type: 'array', items })),
    fc.array(tie('node'), { minLength: 1, maxLength: 2 }).map((anyOf) => ({ anyOf }))
  ),
}));
const rootObject = fc
  .dictionary(key, node, { minKeys: 1, maxKeys: 3 })
  .map((properties) => ({ type: 'object', properties }) as Json);

/** The tokens of the JSON pointer to every node below `root`. */
function pointers(root: Json, prefix: string[] = []): string[][] {
  const out: string[][] = [];
  const visit = (child: Json, tokens: string[]) => {
    out.push(tokens);
    out.push(...pointers(child, tokens));
  };
  for (const [name, child] of Object.entries((root.properties ?? {}) as Record<string, Json>)) {
    visit(child, [...prefix, 'properties', name]);
  }
  if (root.items) visit(root.items, [...prefix, 'items']);
  (root.anyOf ?? []).forEach((child: Json, index: number) => visit(child, [...prefix, 'anyOf', String(index)]));
  return out;
}
const encode = (tokens: string[]) =>
  `#/${tokens.map((token) => token.replace(/~/g, '~0').replace(/\//g, '~1')).join('/')}`;
const at = (root: Json, tokens: string[]) => tokens.reduce((current, token) => current[token], root);
const outputSchema = (document: unknown) =>
  (document as Json).paths['/generated'].get.responses['200'].content['application/json'].schema;

describe('VEC-105 OpenAPI properties over generated routes', () => {
  // @behaviour OAS-065
  test('any non-Path-Item method is skipped with a warning; the document validates', async () => {
    const method = fc.oneof(
      fc.constantFrom('GET', 'PUT', 'POST', 'DELETE', 'PATCH', 'HEAD', 'TRACE'),
      fc.stringMatching(/^[A-Z][A-Z_-]{0,10}$/)
    );
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(method, { minLength: 1, maxLength: 6 }), async (methods) => {
        const routes = methods.map((name) => routeDef(name, '/resource'));
        for (const target of TARGETS) {
          const { document, warnings } = generateOpenAPIDocument(routes, { target });
          await expectValid(target, document);
          const emitted = Object.keys(document.paths['/resource'] ?? {});
          for (const name of methods) {
            const standard = PATH_ITEM_METHODS.includes(name.toLowerCase()) && name !== 'OPTIONS';
            expect({ name, emitted: emitted.includes(name.toLowerCase()) }).toEqual({ name, emitted: standard });
            const warned = warnings.filter((warning) => warning.startsWith(`[OpenAPI] ${name} /resource:`));
            expect({ name, warned: warned.length }).toEqual({ name, warned: standard || name === 'OPTIONS' ? 0 : 1 });
          }
        }
      }),
      { numRuns }
    );
  });

  // @behaviour OAS-066
  test('same-shape paths warn exactly when their OpenAPI paths differ; same path and method keeps the last', async () => {
    await fc.assert(
      fc.asyncProperty(
        shape,
        fc.array(paramName, { minLength: 4, maxLength: 4 }),
        fc.array(paramName, { minLength: 4, maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        async (segments, firstNames, secondNames, trailingSlash, sameMethod) => {
          // Distinct names within one path: `/:id/:id` is not a valid template.
          const uniqueNames = (names: string[]) => names.map((name, index) => `${name}${index}`);
          const first = routePath(segments, uniqueNames(firstNames), false);
          const second = routePath(segments, uniqueNames(secondNames), trailingSlash);
          const secondMethod = sameMethod ? 'GET' : 'POST';
          const routes = [
            routeDef('GET', first, { schema: { operationId: 'first' } }),
            routeDef(secondMethod, second, { schema: { operationId: 'second' } }),
          ];

          for (const target of TARGETS) {
            const { document, warnings } = generateOpenAPIDocument(routes, { target });
            await expectValid(target, document);
            const paths = document.paths as Json;
            const [firstKey, secondKey] = [toOpenAPIPath(first), toOpenAPIPath(second)];
            const equivalent = warnings.filter((warning) => warning.includes('equivalent'));
            const replaced = warnings.filter((warning) => warning.includes('keeps only the last one registered'));

            expect(paths[secondKey][secondMethod.toLowerCase()].operationId).toBe('second');
            if (firstKey === secondKey && sameMethod) {
              expect(Object.keys(paths)).toEqual([firstKey]);
              expect(replaced).toEqual([
                `[OpenAPI] GET ${second}: converts to GET ${secondKey} like GET ${first}; the document keeps only the last one registered.`,
              ]);
            } else {
              expect(paths[firstKey].get.operationId).toBe('first');
              expect(replaced).toEqual([]);
            }
            expect(equivalent).toHaveLength(firstKey === secondKey ? 0 : 1);
            const namesDiffer = firstKey !== secondKey.replace(/\/$/, '');
            expect(equivalent.filter((warning) => warning.includes('OpenAPI forbids'))).toHaveLength(
              equivalent.length && Number(namesDiffer)
            );
            expect(warnings).toHaveLength(equivalent.length + replaced.length);
          }
        }
      ),
      { numRuns }
    );
  });

  // @behaviour OAS-068
  test('a local $ref to any node of the schema is replaced by that node', async () => {
    await fc.assert(
      fc.asyncProperty(rootObject, fc.nat(), fc.boolean(), async (root, pick, inArray) => {
        const all = pointers(root);
        const pointer = all[pick % all.length]!;
        const schema = structuredClone(root);
        const ref = { $ref: encode(pointer) };
        schema.properties.ref = inArray ? { anyOf: [ref] } : ref;

        for (const target of TARGETS) {
          const { document, warnings } = generateOpenAPIDocument([schemaRoute(schema)], { target });
          await expectValid(target, document);
          const output = outputSchema(document);
          expect(inArray ? output.properties.ref.anyOf[0] : output.properties.ref).toEqual(at(output, pointer));
          expect(warnings).toEqual([]);
        }
      }),
      { numRuns }
    );
  });

  // @behaviour OAS-068
  test('a local $ref to nothing, or back into itself, becomes {} with a warning naming it', async () => {
    await fc.assert(
      fc.asyncProperty(rootObject, fc.nat(), async (root, pick) => {
        const all = pointers(root);
        const missing = encode([...all[pick % all.length]!, 'properties', 'missing']);
        const schema = structuredClone(root);
        schema.properties.ref = { $ref: missing };
        schema.properties.loop = { type: 'object', properties: { again: { $ref: '#/properties/loop' } } };

        for (const target of TARGETS) {
          const { document, warnings } = generateOpenAPIDocument([schemaRoute(schema)], { target });
          await expectValid(target, document);
          const output = outputSchema(document);
          expect(output.properties.ref).toEqual({});
          expect(output.properties.loop.properties.again).toEqual({ type: 'object', properties: { again: {} } });
          expect(warnings).toHaveLength(2);
          expect(warnings.filter((warning) => warning.includes(`"${missing}"`))).toHaveLength(1);
          expect(warnings.filter((warning) => warning.includes('"#/properties/loop"'))).toHaveLength(1);
        }
      }),
      { numRuns }
    );
  });
});

// Property tests: random schema trees written with Zod, Valibot and ArkType become valid OpenAPI.
// One abstract tree (strings, numbers, integers, booleans, literals, enums, arrays, records,
// nullable values, unions and objects with optional keys, some named like JSON Schema keywords) is
// built with each library and used as a route's request body and 200 response. The generated
// document must validate as OpenAPI 3.0.3 (`openapi-3.0`) and 3.1.0 (`draft-2020-12`), every local
// `$ref` must resolve, and every node must admit exactly the JSON types of its tree node, with
// arrays, records and objects checked down to their items, values and properties (object keys and
// required keys included).
import { describe, expect, test } from 'bun:test';
import { Validator } from '@seriousme/openapi-schema-validator';
import { type as arktype, type Type } from 'arktype';
import * as fc from 'fast-check';
import * as v from 'valibot';
import { z } from 'zod';
import type { RegisteredRouteDefinition } from '../../src/core/router';
import { generateOpenAPIDocument } from '../../src/openapi/generator';
import { collectLocalRefs, resolveJsonPointer } from '../helpers/openapi-assert';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

type Json = Record<string, any>;

type Node =
  | { kind: 'string'; minLength?: number }
  | { kind: 'number' }
  | { kind: 'integer' }
  | { kind: 'boolean' }
  | { kind: 'literal'; value: string }
  | { kind: 'enum'; values: string[] }
  | { kind: 'array'; item: Node }
  | { kind: 'record'; value: Node }
  | { kind: 'nullable'; inner: Node }
  | { kind: 'union'; options: Node[] }
  | { kind: 'object'; props: Prop[] };

interface Prop {
  name: string;
  node: Node;
  optional: boolean;
}

// Plain names, names that need quoting, and names that are JSON Schema / OpenAPI keywords.
const PROP_NAMES = ['id', 'name', 'with space', 'x-dash', 'type', 'properties', 'items', 'nullable', 'required'];

const word = fc.constantFrom('alpha', 'beta', 'gamma', 'delta');

const { object } = fc.letrec<{ node: Node; object: Node }>((tie) => ({
  node: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    fc.record({ kind: fc.constant('string' as const), minLength: fc.option(fc.nat({ max: 5 }), { nil: undefined }) }),
    fc.constant({ kind: 'number' as const }),
    fc.constant({ kind: 'integer' as const }),
    fc.constant({ kind: 'boolean' as const }),
    fc.record({ kind: fc.constant('literal' as const), value: word }),
    fc.record({ kind: fc.constant('enum' as const), values: fc.uniqueArray(word, { minLength: 1, maxLength: 3 }) }),
    fc.record({ kind: fc.constant('array' as const), item: tie('node') }),
    fc.record({ kind: fc.constant('record' as const), value: tie('node') }),
    fc.record({ kind: fc.constant('nullable' as const), inner: tie('node') }),
    fc.record({ kind: fc.constant('union' as const), options: fc.array(tie('node'), { minLength: 2, maxLength: 3 }) }),
    tie('object')
  ),
  object: fc
    .uniqueArray(fc.record({ name: fc.constantFrom(...PROP_NAMES), node: tie('node'), optional: fc.boolean() }), {
      selector: (prop) => prop.name,
      minLength: 1,
      maxLength: 4,
    })
    .map((props) => ({ kind: 'object' as const, props })),
}));

// --- The same tree in each library -------------------------------------------------------------

function toZod(n: Node): z.ZodType {
  switch (n.kind) {
    case 'string':
      return n.minLength === undefined ? z.string() : z.string().min(n.minLength);
    case 'number':
      return z.number();
    case 'integer':
      return z.number().int();
    case 'boolean':
      return z.boolean();
    case 'literal':
      return z.literal(n.value);
    case 'enum':
      return z.enum(n.values as [string, ...string[]]);
    case 'array':
      return z.array(toZod(n.item));
    case 'record':
      return z.record(z.string(), toZod(n.value));
    case 'nullable':
      return toZod(n.inner).nullable();
    case 'union':
      return z.union(n.options.map(toZod) as [z.ZodType, z.ZodType, ...z.ZodType[]]);
    case 'object':
      return z.object(
        Object.fromEntries(n.props.map((p) => [p.name, p.optional ? toZod(p.node).optional() : toZod(p.node)]))
      );
  }
}

type AnyValibot = v.GenericSchema;
function toValibot(n: Node): AnyValibot {
  switch (n.kind) {
    case 'string':
      return n.minLength === undefined ? v.string() : v.pipe(v.string(), v.minLength(n.minLength));
    case 'number':
      return v.number();
    case 'integer':
      return v.pipe(v.number(), v.integer());
    case 'boolean':
      return v.boolean();
    case 'literal':
      return v.literal(n.value);
    case 'enum':
      return v.picklist(n.values);
    case 'array':
      return v.array(toValibot(n.item));
    case 'record':
      return v.record(v.string(), toValibot(n.value));
    case 'nullable':
      return v.nullable(toValibot(n.inner));
    case 'union':
      return v.union(n.options.map(toValibot));
    case 'object':
      return v.object(
        Object.fromEntries(n.props.map((p) => [p.name, p.optional ? v.optional(toValibot(p.node)) : toValibot(p.node)]))
      );
  }
}

function toArktype(n: Node): Type {
  switch (n.kind) {
    case 'string':
      return n.minLength === undefined ? arktype.string : arktype.string.atLeastLength(n.minLength);
    case 'number':
      return arktype.number;
    case 'integer':
      return arktype('number.integer');
    case 'boolean':
      return arktype.boolean;
    case 'literal':
      return arktype.unit(n.value);
    case 'enum':
      return arktype.enumerated(...n.values);
    case 'array':
      return toArktype(n.item).array() as Type;
    case 'record':
      return arktype.Record('string', toArktype(n.value)) as Type;
    case 'nullable':
      return toArktype(n.inner).or(arktype.null) as Type;
    case 'union':
      return n.options.map(toArktype).reduce((a, b) => a.or(b) as Type);
    case 'object':
      return arktype(
        Object.fromEntries(n.props.map((p) => [p.optional ? `${p.name}?` : p.name, toArktype(p.node)])) as never
      ) as Type;
  }
}

const LIBRARIES = {
  zod: toZod,
  valibot: toValibot,
  arktype: toArktype,
} as const;

// --- Checks ------------------------------------------------------------------------------------

const TARGETS = ['openapi-3.0', 'draft-2020-12'] as const;
const validators = new Map(TARGETS.map((target) => [target, new Validator()]));

function routeWith(input: unknown, output: unknown): RegisteredRouteDefinition {
  return {
    method: 'POST',
    path: '/items',
    options: { method: 'POST', path: '/items', expose: true, schema: { input, output: { 200: output } } },
  } as RegisteredRouteDefinition;
}

/** Follows `$ref`s (and a 3.0 single-entry `allOf` ref wrapper) to the schema they name. */
function deref(document: Json, schema: Json): Json {
  let current = schema;
  for (let hops = 0; hops < 10; hops += 1) {
    if (typeof current.$ref === 'string') {
      current = resolveJsonPointer(document, current.$ref) as Json;
    } else if (Array.isArray(current.allOf) && current.allOf.length === 1 && Object.keys(current).length === 1) {
      current = current.allOf[0];
    } else {
      return current;
    }
  }
  return current;
}

/** The JSON types a node's values have (`integer` stands for whole numbers, so `number` covers it). */
function expectedTypes(n: Node): Set<string> {
  const types = nodeTypes(n);
  if (types.has('number')) types.delete('integer');
  return types;
}

function nodeTypes(n: Node): Set<string> {
  switch (n.kind) {
    case 'literal':
    case 'enum':
      return new Set(['string']);
    case 'record':
      return new Set(['object']);
    case 'nullable':
      return new Set([...nodeTypes(n.inner), 'null']);
    case 'union':
      return new Set(n.options.flatMap((option) => [...nodeTypes(option)]));
    default:
      return new Set([n.kind]);
  }
}

const jsonType = (value: unknown): string =>
  value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;

/** The JSON types a generated schema admits: `type` (string or list), 3.0 `nullable`, `const`, `enum`, unions. */
function admittedTypes(document: Json, located: Json): Set<string> {
  const schema = deref(document, located);
  const types = new Set<string>();
  for (const key of ['anyOf', 'oneOf'] as const) {
    for (const branch of schema[key] ?? []) for (const type of admittedTypes(document, branch)) types.add(type);
  }
  if (typeof schema.type === 'string') types.add(schema.type);
  if (Array.isArray(schema.type)) for (const type of schema.type) types.add(type);
  if ('const' in schema) types.add(jsonType(schema.const));
  if (Array.isArray(schema.enum))
    for (const value of schema.enum) if (value !== null || !schema.nullable) types.add(jsonType(value));
  if (schema.nullable === true) types.add('null');
  // A whole number is also a number.
  if (types.has('number')) types.delete('integer');
  return types;
}

/**
 * Checks a generated schema against its tree node: the same JSON types at every node reached, and
 * for an array, record or object (not inside a union, whose branches libraries may merge or reorder)
 * its items, values, property names, required keys and properties. With `loose` (a schema without
 * a JSON Schema converter, documented as best-effort introspection) a node may admit more than its
 * values, never less: no type, or more types, but every expected type.
 */
function checkNode(document: Json, located: Json, n: Node, at: string, problems: string[], loose: boolean): void {
  const want = [...expectedTypes(n)].sort();
  const admitted = admittedTypes(document, located);
  const got = [...admitted].sort();
  if (loose) {
    if (admitted.size === 0) return;
    const missing = want.filter((type) => !admitted.has(type) && !(type === 'integer' && admitted.has('number')));
    if (missing.length > 0) {
      problems.push(`${at}: admits ${JSON.stringify(got)}, which leaves out ${JSON.stringify(missing)}`);
      return;
    }
  } else if (JSON.stringify(want) !== JSON.stringify(got)) {
    problems.push(`${at}: admits ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
    return;
  }
  const schema = deref(document, located);
  if (n.kind === 'array') {
    // Loose: no `items` admits any item.
    if (schema.items === undefined) {
      if (!loose) problems.push(`${at}: array without items`);
    } else checkNode(document, schema.items, n.item, `${at}[]`, problems, loose);
  } else if (n.kind === 'record') {
    // Loose: no `additionalProperties` schema admits any value.
    if (typeof schema.additionalProperties !== 'object') {
      if (!loose) problems.push(`${at}: record without additionalProperties`);
    } else checkNode(document, schema.additionalProperties, n.value, `${at}{}`, problems, loose);
  } else if (n.kind === 'object') {
    const names = Object.keys(schema.properties ?? {}).sort();
    const required = [...(schema.required ?? [])].sort();
    const wantNames = n.props.map((p) => p.name).sort();
    const wantRequired = n.props
      .filter((p) => !p.optional)
      .map((p) => p.name)
      .sort();
    if (JSON.stringify(names) !== JSON.stringify(wantNames)) problems.push(`${at}: properties ${names}`);
    if (JSON.stringify(required) !== JSON.stringify(wantRequired)) problems.push(`${at}: required ${required}`);
    for (const p of n.props) {
      if (schema.properties?.[p.name] !== undefined) {
        checkNode(document, schema.properties[p.name], p.node, `${at}.${p.name}`, problems, loose);
      }
    }
  }
}

describe('OpenAPI documents from random Zod, Valibot and ArkType schemas', () => {
  // @behaviour OAS-062
  test('validate as OpenAPI 3.0.3 and 3.1.0, resolve every $ref and keep the type of every node', async () => {
    await fc.assert(
      fc.asyncProperty(
        object,
        fc.constantFrom(...(Object.keys(LIBRARIES) as (keyof typeof LIBRARIES)[])),
        async (tree, library) => {
          const build = LIBRARIES[library];
          // The request input puts the tree under `body`; the response is the tree itself.
          const input = build({ kind: 'object', props: [{ name: 'body', node: tree, optional: false }] });
          const output = build(tree);
          for (const target of TARGETS) {
            const { document } = generateOpenAPIDocument([routeWith(input, output)], { target });
            const label = { library, target };

            const result = await validators.get(target)!.validate(document);
            expect({ ...label, errors: result.errors, valid: result.valid }).toEqual({
              ...label,
              errors: undefined,
              valid: true,
            });
            expect(document.openapi).toBe(target === 'openapi-3.0' ? '3.0.3' : '3.1.0');
            for (const { ref, at } of collectLocalRefs(document)) {
              expect({
                ...label,
                ref,
                at,
                resolves: (() => {
                  try {
                    resolveJsonPointer(document, ref);
                    return true;
                  } catch {
                    return false;
                  }
                })(),
              }).toEqual({ ...label, ref, at, resolves: true });
            }

            const operation = (document.paths as Json)['/items'].post;
            const problems: string[] = [];
            // The request body is the input's `body` key, so both schemas are the tree. Valibot has no
            // JSON Schema converter of its own, so it gets the documented best-effort introspection.
            const loose = library === 'valibot';
            const body = operation.requestBody.content['application/json'].schema;
            checkNode(document as Json, body, tree, 'input', problems, loose);
            const response = operation.responses['200'].content['application/json'].schema;
            checkNode(document as Json, response, tree, 'output', problems, loose);
            expect({ ...label, tree, problems }).toEqual({ ...label, tree, problems: [] });
          }
        }
      ),
      { numRuns }
    );
  });
});

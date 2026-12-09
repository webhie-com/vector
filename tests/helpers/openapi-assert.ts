import { expect } from 'bun:test';
import { Validator } from '@seriousme/openapi-schema-validator';
import type { StandardJSONSchemaV1, StandardSchemaV1 } from '../../src/index';
import type { TestApp } from '../harness';

type Json = Record<string, unknown>;

function isPlainObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function decodeJsonPointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function resolveJsonPointer(document: unknown, pointer: string): unknown {
  if (!pointer.startsWith('#/')) {
    throw new Error(`Only local document refs are supported, got: ${pointer}`);
  }

  let current: unknown = document;
  const segments = pointer.slice(2).split('/');
  for (const segment of segments) {
    const key = decodeJsonPointerSegment(segment);
    if (Array.isArray(current)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        throw new Error(`Invalid array index "${key}" while resolving pointer: ${pointer}`);
      }
      current = current[index];
    } else if (isPlainObject(current)) {
      if (!Object.prototype.hasOwnProperty.call(current, key)) {
        throw new Error(`Missing key "${key}" while resolving pointer: ${pointer}`);
      }
      current = current[key];
    } else {
      throw new Error(`Cannot descend into non-object at "${key}" while resolving pointer: ${pointer}`);
    }
  }
  return current;
}

const LITERAL_VALUE_KEYS = new Set(['default', 'example', 'enum', 'const']);
const MAP_CONTAINER_KEYS = new Set([
  'responses',
  'schemas',
  'parameters',
  'requestBodies',
  'headers',
  'links',
  'callbacks',
  'pathItems',
  'properties',
  'patternProperties',
  'dependentSchemas',
  'dependencies',
  '$defs',
  'definitions',
]);

export function collectLocalRefs(node: unknown, path = '#'): Array<{ ref: string; at: string }> {
  const refs: Array<{ ref: string; at: string }> = [];

  if (Array.isArray(node)) {
    node.forEach((item, index) => {
      refs.push(...collectLocalRefs(item, `${path}/${index}`));
    });
    return refs;
  }

  if (!isPlainObject(node)) return refs;

  if (typeof node.$ref === 'string' && node.$ref.startsWith('#')) {
    refs.push({ ref: node.$ref, at: path });
  }

  if (isPlainObject(node.discriminator) && isPlainObject(node.discriminator.mapping)) {
    for (const [mapKey, mappedRef] of Object.entries(node.discriminator.mapping)) {
      if (typeof mappedRef === 'string' && mappedRef.startsWith('#')) {
        refs.push({ ref: mappedRef, at: `${path}/discriminator/mapping/${mapKey}` });
      }
    }
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' || key === 'discriminator' || key.startsWith('x-') || LITERAL_VALUE_KEYS.has(key)) continue;
    if (key === 'examples') {
      if (isPlainObject(value)) {
        for (const [entryKey, entryValue] of Object.entries(value)) {
          refs.push(...collectLocalRefs(entryValue, `${path}/examples/${entryKey}`));
        }
      }
      continue;
    }
    if (MAP_CONTAINER_KEYS.has(key) && isPlainObject(value)) {
      for (const [entryKey, entryValue] of Object.entries(value)) {
        refs.push(...collectLocalRefs(entryValue, `${path}/${key}/${entryKey}`));
      }
      continue;
    }
    refs.push(...collectLocalRefs(value, `${path}/${key}`));
  }

  return refs;
}

export async function assertValidOpenAPIDocument(document: Json, validator = new Validator()): Promise<void> {
  const result = await validator.validate(document);

  if (!result.valid) {
    const detail = typeof result.errors === 'string' ? result.errors : JSON.stringify(result.errors ?? [], null, 2);
    throw new Error(`OpenAPI document failed meta-schema validation:\n${detail}`);
  }

  for (const { ref, at } of collectLocalRefs(document)) {
    try {
      resolveJsonPointer(document, ref);
    } catch (error) {
      throw new Error(`Dangling $ref "${ref}" at ${at}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const RESPONSE_STATUS_KEY = /^([1-5]\d\d|[1-5]XX|default)$/;
const PATH_TEMPLATE_PLACEHOLDER = /\{(\w+)\}/g;

/**
 * Semantics the JSON meta-schema cannot express: unique operationIds, path
 * parameters that exactly match template placeholders, no body on GET/HEAD,
 * and valid response status keys.
 */
export function assertOpenAPISemantics(document: Json): void {
  const paths = isPlainObject(document.paths) ? (document.paths as Record<string, unknown>) : {};
  const seenOperationIds = new Set<string>();

  for (const [pathKey, pathItem] of Object.entries(paths)) {
    if (/(?:^|\/|\.):\w+/.test(pathKey)) {
      throw new Error(`Path key "${pathKey}" still contains ":" (route params must be {name} templates).`);
    }

    const templateParams = new Set<string>();
    for (const match of pathKey.matchAll(PATH_TEMPLATE_PLACEHOLDER)) {
      if (match[1]) templateParams.add(match[1]);
    }

    if (!isPlainObject(pathItem)) continue;

    for (const [method, operation] of Object.entries(pathItem)) {
      if (!isPlainObject(operation)) continue;
      const where = `${method.toUpperCase()} ${pathKey}`;

      if (typeof operation.operationId === 'string') {
        if (seenOperationIds.has(operation.operationId)) {
          throw new Error(`Duplicate operationId "${operation.operationId}" on ${where}.`);
        }
        seenOperationIds.add(operation.operationId);
      }

      const declaredPathParams = new Set<string>();
      if (Array.isArray(operation.parameters)) {
        for (const parameter of operation.parameters) {
          if (isPlainObject(parameter) && parameter.in === 'path') {
            declaredPathParams.add(String(parameter.name));
          }
        }
      }

      for (const name of templateParams) {
        if (!declaredPathParams.has(name)) {
          throw new Error(`${where}: path placeholder "{${name}}" has no matching in:'path' parameter.`);
        }
      }
      for (const name of declaredPathParams) {
        if (!templateParams.has(name)) {
          throw new Error(`${where}: in:'path' parameter "${name}" is not declared in the path template.`);
        }
      }

      if ((method === 'get' || method === 'head') && operation.requestBody !== undefined) {
        throw new Error(`${where}: GET/HEAD operations must not declare a requestBody.`);
      }

      if (isPlainObject(operation.responses)) {
        for (const status of Object.keys(operation.responses)) {
          if (!RESPONSE_STATUS_KEY.test(status)) {
            throw new Error(`${where}: invalid response status key "${status}".`);
          }
        }
      }
    }
  }
}

type AnyJson = Record<string, any>;

/**
 * `GET /openapi.json` from `app`: a 200 whose body is a valid OpenAPI document, with its refs resolving.
 * Compiling the meta-schema dominates validation, so a loop over many documents of one OpenAPI version
 * can pass the same `validator` to each call.
 */
export async function fetchValidDocument(app: TestApp, validator?: Validator): Promise<AnyJson> {
  const res = await app.fetch('/openapi.json');
  expect(res.status).toBe(200);
  const doc = (await res.json()) as AnyJson;
  await assertValidOpenAPIDocument(doc, validator);
  assertOpenAPISemantics(doc);
  return doc;
}

/** The `[OpenAPI]` warnings `app` logged. */
export function openapiWarnings(app: TestApp): string[] {
  return app.logs
    .filter((entry) => entry.level === 'warn' && entry.text.includes('[OpenAPI]'))
    .map((entry) => entry.text);
}

/** A Standard Schema validator that accepts any value and whose JSON Schema (input and output) is `jsonSchema`. */
export function jsonSchemaValidator(jsonSchema: Record<string, unknown>): StandardSchemaV1 & StandardJSONSchemaV1 {
  const convert = () => structuredClone(jsonSchema);
  return {
    '~standard': {
      version: 1,
      vendor: 'openapi-assert',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: convert, output: convert },
    },
  };
}

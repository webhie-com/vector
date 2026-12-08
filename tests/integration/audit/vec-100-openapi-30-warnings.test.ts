// Regression tests for VEC-100 (audit OAS-2 and OAS-8), driven through a real server started by Vector.
//
// OAS-2: with the default `openapi-3.0` target, JSON Schema keywords that OpenAPI 3.0.3 does not have
// (`contentEncoding` from zod `z.base64url()` / `z.file()`, `dependentRequired`, `patternProperties`, ...)
// reached `/openapi.json`, so the document failed OpenAPI 3.0.3 validation.
// OAS-8: generation warnings were only logged when the undocumented `LOG_LEVEL=debug` was set, and
// never for routes added after the first build, so the warnings docs/openapi.md promises (placeholder
// OAuth URLs, converter fallbacks) were invisible.
//
// Documented contract (docs/openapi.md, Notes): an `openapi-3.0` document keeps only the fields of the
// OpenAPI 3.0.3 Schema Object, drops every other keyword with one warning per keyword and route, and
// generation warnings are logged at `warn` in development only, honouring `VECTOR_LOG_LEVEL`.
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import {
  AuthKind,
  OpenApiSecuritySchemeType,
  route,
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
} from '../../../src/index';
import { authenticate, type StartAppOptions, startApp, type TestApp } from '../../harness';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

/** A validator that accepts any value and whose JSON Schema (input and output) is `jsonSchema`. */
function jsonSchemaValidator(jsonSchema: Json): StandardSchemaV1 & StandardJSONSchemaV1 {
  const convert = () => structuredClone(jsonSchema);
  return {
    '~standard': {
      version: 1,
      vendor: 'vec-100',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: convert, output: convert },
    },
  };
}

/** Set (string) or delete (undefined) environment variables; returns a function that restores them. */
function setEnv(values: Record<string, string | undefined>): () => void {
  const previous = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  const apply = (next: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(next)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  };
  apply(values);
  return () => apply(previous);
}

/** Fetch the document with the given log environment in force while it is generated. */
async function fetchDocument(app: TestApp, env: Record<string, string | undefined> = {}): Promise<Json> {
  const restore = setEnv(env);
  try {
    const res = await app.fetch('/openapi.json');
    expect(res.status).toBe(200);
    return (await res.json()) as Json;
  } finally {
    restore();
  }
}

/**
 * Start an app with the given log environment in force while it starts, which is when the document is
 * first generated (VEC-105). The harness sets `VECTOR_LOG_LEVEL=debug` before Vector starts, so the
 * variables are applied from the `startup` hook and restored once the app is up.
 */
async function startAppWithLogEnv(options: StartAppOptions, env: Record<string, string | undefined>): Promise<TestApp> {
  let restore = () => {};
  try {
    return await startApp({
      ...options,
      config: {
        ...options.config,
        startup: () => {
          restore = setEnv(env);
        },
      },
    });
  } finally {
    restore();
  }
}

/** The default log level: `VECTOR_LOG_LEVEL` unset, and no `LOG_LEVEL` either. */
const DEFAULT_LOG_LEVEL = { VECTOR_LOG_LEVEL: undefined, LOG_LEVEL: undefined };

const warnLines = (app: TestApp, ...needles: string[]) =>
  app.logs.filter((entry) => entry.level === 'warn' && needles.every((needle) => entry.text.includes(needle)));

const loggedLines = (app: TestApp, ...needles: string[]) =>
  app.logs.filter((entry) => needles.every((needle) => entry.text.includes(needle)));

const droppedKeywordLines = (app: TestApp) => warnLines(app, 'dropped JSON Schema keyword');

/** Every object key anywhere in `value`. */
function keysAnywhere(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) keysAnywhere(item, out);
  } else if (value && typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      out.add(key);
      keysAnywhere(entry, out);
    }
  }
  return out;
}

/**
 * JSON Schema keywords (2019-09, 2020-12 and draft-07) that the OpenAPI 3.0.3 Schema Object does not
 * define, plus an unknown future keyword, with a sample value each. `const`, `examples`, `prefixItems`
 * and `additionalItems` are converted rather than dropped, so they are not listed.
 */
const NON_30_KEYWORDS = new Map<string, unknown>([
  ['$schema', 'https://json-schema.org/draft/2020-12/schema'],
  ['$id', 'https://example.com/schemas/nested'],
  ['$anchor', 'node'],
  ['$dynamicAnchor', 'node'],
  ['$dynamicRef', '#node'],
  ['$recursiveAnchor', true],
  ['$recursiveRef', '#'],
  ['$vocabulary', { 'https://json-schema.org/draft/2020-12/vocab/core': true }],
  ['$comment', 'internal note'],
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
  ['someFutureKeyword', { type: 'string' }],
]);

/** Keywords the generator legitimately consumes at the root of converter output (lifted or stripped). */
const ROOT_METADATA = new Set(['$schema', '$id', '$defs', 'definitions']);

/** Converter output that uses `keyword` at every depth: root, properties, items, combinators, not, maps, $defs. */
function outputUsing(keyword: string, value: unknown): Json {
  const node = () => ({ type: 'object', properties: { a: { type: 'string' } }, [keyword]: structuredClone(value) });
  return {
    type: 'object',
    ...(ROOT_METADATA.has(keyword) ? {} : { [keyword]: structuredClone(value) }),
    properties: {
      inProperty: node(),
      inItems: { type: 'array', items: node() },
      inAllOf: { allOf: [node()] },
      inAnyOf: { anyOf: [node(), { type: 'integer' }] },
      inNullable: { anyOf: [node(), { type: 'null' }] },
      inOneOf: { oneOf: [node(), { type: 'integer' }] },
      inNot: { not: node() },
      inAdditionalProperties: { type: 'object', additionalProperties: node() },
      inComponent: { $ref: '#/$defs/Component' },
    },
    $defs: { Component: node() },
  };
}

/** Converter input that uses `keyword` on the body, a nested body property and a query parameter. */
function inputUsing(keyword: string, value: unknown): Json {
  return {
    type: 'object',
    properties: {
      body: {
        type: 'object',
        [keyword]: structuredClone(value),
        properties: { nested: { type: 'string', [keyword]: structuredClone(value) } },
      },
      query: { type: 'object', properties: { q: { type: 'string', [keyword]: structuredClone(value) } } },
    },
  };
}

describe('VEC-100 (OAS-2): openapi-3.0 documents validate as OpenAPI 3.0.3', () => {
  // @behaviour OAS-009 OAS-062
  test('zod base64/base64url/file and dependentRequired/patternProperties/$comment validate as 3.0.3 (repro)', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/upload',
            expose: true,
            schema: {
              input: z.object({
                body: z.object({ encoded: z.string().base64(), token: z.base64url(), file: z.file() }),
              }),
              output: { 200: z.object({ encoded: z.string().base64(), token: z.base64url() }) },
            },
          },
          () => ({ encoded: '', token: '' })
        ),
        route(
          {
            method: 'POST',
            path: '/payment',
            expose: true,
            schema: {
              input: z.object({
                body: z.object({ card: z.string().optional(), cvc: z.string().optional() }).meta({
                  $comment: 'cvc is required with a card',
                  dependentRequired: { card: ['cvc'] },
                  patternProperties: { '^x-': { type: 'string' } },
                }),
              }),
            },
          },
          () => ({ ok: true })
        ),
      ],
      config: { development: true },
    });

    const doc = await fetchDocument(app);
    expect(doc.openapi).toBe('3.0.3');
    await assertValidOpenAPIDocument(doc);
    assertOpenAPISemantics(doc);

    // Keywords 3.0 has are kept: the format and pattern still describe the values.
    const upload = doc.paths['/upload'].post.requestBody.content['application/json'].schema;
    expect(upload.properties.token).toEqual({ type: 'string', format: 'base64url', pattern: '^[A-Za-z0-9_-]*$' });
    expect(upload.properties.file).toEqual({ type: 'string', format: 'binary' });
    const payment = doc.paths['/payment'].post.requestBody.content['application/json'].schema;
    expect(Object.keys(payment).sort()).toEqual(['properties', 'type']);
  });

  // @behaviour OAS-062
  test.each([
    ...NON_30_KEYWORDS.keys(),
  ])('%s is dropped at every depth with one warning for the route', async (keyword) => {
    const value = NON_30_KEYWORDS.get(keyword);
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/keyword',
            expose: true,
            schema: {
              input: jsonSchemaValidator(inputUsing(keyword, value)),
              output: { 200: jsonSchemaValidator(outputUsing(keyword, value)) },
            },
          },
          () => ({})
        ),
      ],
      config: { development: true },
    });

    const doc = await fetchDocument(app);
    expect(doc.openapi).toBe('3.0.3');
    await assertValidOpenAPIDocument(doc);
    assertOpenAPISemantics(doc);
    expect(keysAnywhere(doc.paths).has(keyword)).toBe(false);
    expect(keysAnywhere(doc.components).has(keyword)).toBe(false);
    // The schemas themselves survive: the query parameter and the lifted component are still there.
    expect(doc.paths['/keyword'].post.parameters).toEqual([
      expect.objectContaining({ name: 'q', in: 'query', schema: { type: 'string' } }),
    ]);
    expect(Object.values(doc.components.schemas)).toContainEqual({
      type: 'object',
      properties: { a: { type: 'string' } },
    });

    // One warning for the keyword and the route, although it occurs in many places and in both the
    // input and the output schema; no other keyword is reported.
    expect(warnLines(app, `"${keyword}"`, '/keyword')).toHaveLength(1);
    expect(droppedKeywordLines(app)).toHaveLength(1);
  });

  // @behaviour OAS-062
  test('every OpenAPI 3.0.3 Schema Object field is kept unchanged and nothing is reported', async () => {
    const schema = {
      type: 'object',
      title: 'Everything',
      description: 'Uses every Schema Object field',
      required: ['kind'],
      minProperties: 1,
      maxProperties: 20,
      nullable: true,
      readOnly: false,
      writeOnly: false,
      deprecated: true,
      default: { kind: 'a' },
      example: { kind: 'a' },
      externalDocs: { url: 'https://example.com/docs' },
      xml: { name: 'everything' },
      discriminator: { propertyName: 'kind' },
      'x-vendor': { if: true, $comment: 'extensions are opaque' },
      properties: {
        kind: { type: 'string', enum: ['a', 'b'] },
        text: { type: 'string', format: 'email', pattern: '^.+@.+$', minLength: 3, maxLength: 99 },
        number: {
          type: 'number',
          multipleOf: 0.5,
          minimum: 0,
          maximum: 10,
          exclusiveMinimum: true,
          exclusiveMaximum: true,
        },
        list: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 3, uniqueItems: true },
        either: { oneOf: [{ type: 'string' }, { type: 'integer' }] },
        any: { anyOf: [{ type: 'string' }, { type: 'boolean' }] },
        all: { allOf: [{ type: 'object' }] },
        notString: { not: { type: 'string' } },
        map: { type: 'object', additionalProperties: { type: 'string' } },
      },
    };
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/everything',
            expose: true,
            schema: { output: { 200: jsonSchemaValidator(schema) } },
          },
          () => ({ kind: 'a' })
        ),
      ],
      config: { development: true },
    });

    const doc = await fetchDocument(app);
    await assertValidOpenAPIDocument(doc);
    expect(doc.paths['/everything'].get.responses['200'].content['application/json'].schema).toEqual(schema);
    expect(droppedKeywordLines(app)).toEqual([]);
  });

  // @behaviour OAS-009 OAS-062
  test.each([
    'draft-2020-12',
    'draft-07',
  ] as const)('the %s target keeps those keywords (3.1.0 output)', async (target) => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/upload',
            expose: true,
            schema: {
              input: jsonSchemaValidator({
                type: 'object',
                properties: {
                  body: {
                    type: 'object',
                    $comment: 'kept',
                    dependentRequired: { a: ['b'] },
                    patternProperties: { '^x_': { type: 'string' } },
                    properties: { file: { type: 'string', contentEncoding: 'base64' } },
                  },
                },
              }),
            },
          },
          () => ({})
        ),
      ],
      config: { development: true, openapi: { target } },
    });

    const doc = await fetchDocument(app);
    expect(doc.openapi).toBe('3.1.0');
    await assertValidOpenAPIDocument(doc);
    expect(doc.paths['/upload'].post.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      $comment: 'kept',
      dependentRequired: { a: ['b'] },
      patternProperties: { '^x_': { type: 'string' } },
      properties: { file: { type: 'string', contentEncoding: 'base64' } },
    });
    expect(droppedKeywordLines(app)).toEqual([]);
  });
});

/** A converter that cannot produce JSON Schema for any target, so generation falls back to `{}` and warns. */
const unconvertible: StandardSchemaV1 & StandardJSONSchemaV1 = {
  '~standard': {
    version: 1,
    vendor: 'vec-100',
    validate: (value: unknown) => ({ value }),
    jsonSchema: {
      input: () => {
        throw new Error('no JSON Schema for this type');
      },
      output: () => {
        throw new Error('no JSON Schema for this type');
      },
    },
  },
};

/** A route whose output schema falls back to `{}`: generation warns about it, naming the route. */
const opaqueRoute = (path: string) =>
  route({ method: 'GET', path, expose: true, schema: { output: { 200: unconvertible } } }, () => ({}));

/** A route whose output schema uses `contentEncoding`, which the 3.0 document drops with a warning. */
const encodedRoute = (path: string) =>
  route(
    {
      method: 'GET',
      path,
      expose: true,
      schema: { output: { 200: jsonSchemaValidator({ type: 'string', contentEncoding: 'base64' }) } },
    },
    () => ''
  );

/** A route on an `OAuth2` scheme, emitted with placeholder URLs (and a warning) unless overridden. */
const oauthRoute = (path: string) => route({ method: 'GET', path, expose: true, auth: AuthKind.OAuth2 }, () => ({}));

describe('VEC-100 (OAS-8): generation warnings are logged in development', () => {
  // @behaviour OAS-063
  test('development, default log level: a warning is logged at warn exactly once', async () => {
    await using app = await startAppWithLogEnv(
      { routes: [opaqueRoute('/opaque')], config: { development: true, openapi: { docs: true } } },
      DEFAULT_LOG_LEVEL
    );

    await fetchDocument(app, DEFAULT_LOG_LEVEL);
    await fetchDocument(app, DEFAULT_LOG_LEVEL);
    const restore = setEnv(DEFAULT_LOG_LEVEL);
    try {
      expect((await app.fetch('/docs')).status).toBe(200);
      expect((await app.fetch('/docs/openapi.json')).status).toBe(200);
    } finally {
      restore();
    }

    expect(loggedLines(app, '/opaque')).toEqual([{ level: 'warn', text: expect.stringContaining('/opaque') }]);
  });

  // @behaviour OAS-063
  test('outside development nothing is logged, at any log level; the same app in development logs', async () => {
    const routes = [opaqueRoute('/opaque'), encodedRoute('/encoded'), oauthRoute('/sso')];
    const config = { auth: authenticate, openapi: { enabled: true } };
    for (const level of ['debug', undefined]) {
      await using production = await startApp({ routes, config: { ...config, development: false } });
      await fetchDocument(production, { VECTOR_LOG_LEVEL: level, LOG_LEVEL: 'debug' });
      expect(loggedLines(production, '/opaque')).toEqual([]);
      expect(loggedLines(production, '/encoded')).toEqual([]);
      expect(loggedLines(production, 'https://example.com/')).toEqual([]);
    }

    // Control: the same routes and config in development log all three warnings.
    await using development = await startApp({ routes, config: { ...config, development: true } });
    await fetchDocument(development, DEFAULT_LOG_LEVEL);
    expect(warnLines(development, '/opaque')).toHaveLength(1);
    expect(warnLines(development, '"contentEncoding"', '/encoded')).toHaveLength(1);
    expect(warnLines(development, 'https://example.com/')).toHaveLength(1);
  });

  // @behaviour OAS-063
  test('VECTOR_LOG_LEVEL decides; LOG_LEVEL is not consulted', async () => {
    const cases = [
      { env: { VECTOR_LOG_LEVEL: 'warn', LOG_LEVEL: undefined }, logged: 1 },
      { env: { VECTOR_LOG_LEVEL: 'info', LOG_LEVEL: 'error' }, logged: 1 },
      { env: { VECTOR_LOG_LEVEL: 'error', LOG_LEVEL: undefined }, logged: 0 },
      { env: { VECTOR_LOG_LEVEL: 'error', LOG_LEVEL: 'debug' }, logged: 0 },
      { env: { VECTOR_LOG_LEVEL: 'silent', LOG_LEVEL: 'debug' }, logged: 0 },
    ];
    for (const { env, logged } of cases) {
      await using app = await startAppWithLogEnv(
        { routes: [opaqueRoute('/opaque')], config: { development: true } },
        env
      );
      await fetchDocument(app, env);
      expect({ env, logged: warnLines(app, '/opaque').length }).toEqual({ env, logged });
    }
  });

  // @behaviour OAS-060 OAS-033
  test('a converter failure that falls back to {} logs a warning naming the route', async () => {
    await using app = await startApp({ routes: [opaqueRoute('/opaque')], config: { development: true } });

    const doc = await fetchDocument(app, DEFAULT_LOG_LEVEL);
    expect(doc.paths['/opaque'].get.responses['200'].content['application/json'].schema).toEqual({});
    expect(warnLines(app, '/opaque')).toHaveLength(1);
  });

  // @behaviour OAS-061 OAS-049
  test.each([
    AuthKind.OAuth2,
    AuthKind.OpenIdConnect,
  ])('%s placeholder URLs log a warning unless overridden', async (kind) => {
    const routes = [route({ method: 'GET', path: '/sso', expose: true, auth: kind }, () => ({}))];

    await using placeholder = await startApp({ routes, config: { development: true, auth: authenticate } });
    const doc = await fetchDocument(placeholder, DEFAULT_LOG_LEVEL);
    expect(JSON.stringify(doc.components.securitySchemes)).toContain('https://example.com/');
    expect(warnLines(placeholder, kind, 'https://example.com/')).toHaveLength(1);

    const override =
      kind === AuthKind.OAuth2
        ? {
            type: OpenApiSecuritySchemeType.OAuth2,
            flows: { clientCredentials: { tokenUrl: 'https://auth.test/token', scopes: {} } },
          }
        : {
            type: OpenApiSecuritySchemeType.OpenIdConnect,
            openIdConnectUrl: 'https://auth.test/.well-known/openid-configuration',
          };
    await using overridden = await startApp({
      routes,
      config: { development: true, auth: authenticate, openapi: { auth: { securitySchemes: { [kind]: override } } } },
    });
    await fetchDocument(overridden, DEFAULT_LOG_LEVEL);
    expect(warnLines(overridden, 'https://example.com/')).toEqual([]);
  });
});

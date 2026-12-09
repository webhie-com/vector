// Operation metadata, responses and path parameters in `/openapi.json` of real servers.
// Documented contract: docs/openapi.md ("Simple Output Schema Example" and "Notes"), docs/routing.md
// (route options) and docs/schema-validation.md ("Output Schemas").
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { depRoute, route } from '../../../src/index';
import { startApp, type TestApp } from '../../harness';
import { assertOpenAPISemantics, assertValidOpenAPIDocument } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

const TARGETS = ['openapi-3.0', 'draft-2020-12'] as const;

async function fetchValidDocument(app: TestApp): Promise<Json> {
  const res = await app.fetch('/openapi.json');
  expect(res.status).toBe(200);
  const doc = (await res.json()) as Json;
  await assertValidOpenAPIDocument(doc);
  assertOpenAPISemantics(doc);
  return doc;
}

const openapiWarnings = (app: TestApp) =>
  app.logs.filter((entry) => entry.level === 'warn' && entry.text.includes('[OpenAPI]')).map((entry) => entry.text);

const ok = () => ({ ok: true });

describe('deprecation and descriptions', () => {
  // @behaviour OAS-016
  test('deprecated: true and depRoute() mark the operation deprecated; other operations are not', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/old', expose: true, deprecated: true }, ok),
        depRoute({ method: 'POST', path: '/older', expose: true }, ok),
        route({ method: 'GET', path: '/current', expose: true, deprecated: false }, ok),
        route({ method: 'GET', path: '/plain', expose: true }, ok),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/old'].get.deprecated).toBe(true);
    expect(doc.paths['/older'].post.deprecated).toBe(true);
    expect(doc.paths['/current'].get).not.toHaveProperty('deprecated');
    expect(doc.paths['/plain'].get).not.toHaveProperty('deprecated');
    // The deprecated routes are still served.
    expect((await app.fetch('/old')).status).toBe(200);
    expect((await app.fetch('/older', { method: 'POST' })).status).toBe(200);
  });

  // @behaviour OAS-018 OAS-017
  test('schema.descrition is the description when description is absent or blank; description wins', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/typo', expose: true, schema: { descrition: '  Old spelling.  ' } }, ok),
        route(
          { method: 'GET', path: '/blank', expose: true, schema: { description: '   ', descrition: 'Fallback.' } },
          ok
        ),
        route({ method: 'GET', path: '/both', expose: true, schema: { description: 'New.', descrition: 'Old.' } }, ok),
        route({ method: 'GET', path: '/meta', expose: true, schema: { tag: 'Admin', summary: ' List things ' } }, ok),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/typo'].get.description).toBe('Old spelling.');
    expect(doc.paths['/blank'].get.description).toBe('Fallback.');
    expect(doc.paths['/both'].get.description).toBe('New.');
    expect(doc.paths['/meta'].get).toMatchObject({ tags: ['Admin'], summary: 'List things' });
    expect(doc.paths['/meta'].get).not.toHaveProperty('description');
  });

  // With no `schema.summary`/`schema.description`, the input schema's title and description fill them,
  // then the first response schema's.
  // @behaviour OAS-017
  test('summary and description come from the input schema, then from a response schema', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/from-input',
            expose: true,
            schema: {
              input: z.object({ body: z.object({ a: z.string() }) }).meta({ title: 'Make', description: 'Makes a.' }),
              output: z.object({ id: z.string() }).meta({ title: 'Ignored', description: 'Ignored too.' }),
            },
          },
          ok
        ),
        route(
          {
            method: 'GET',
            path: '/from-output',
            expose: true,
            schema: {
              output: {
                204: z.object({ never: z.string() }),
                200: z.object({ id: z.string() }).meta({ title: 'Thing', description: 'One thing.' }),
              },
            },
          },
          ok
        ),
        route(
          {
            method: 'GET',
            path: '/explicit',
            expose: true,
            schema: {
              summary: 'Explicit',
              output: z.object({ id: z.string() }).meta({ title: 'Thing', description: 'From output.' }),
            },
          },
          ok
        ),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/from-input'].post).toMatchObject({ summary: 'Make', description: 'Makes a.' });
    expect(doc.paths['/from-output'].get).toMatchObject({ summary: 'Thing', description: 'One thing.' });
    expect(doc.paths['/explicit'].get).toMatchObject({ summary: 'Explicit', description: 'From output.' });
  });
});

describe('responses', () => {
  // The example in docs/openapi.md, "Simple Output Schema Example".
  // @behaviour OAS-021
  test.each(TARGETS)('%s: output { 201: Schema } on POST /users documents the 201 JSON schema', async (target) => {
    const CreateUserInput = z.object({ body: z.object({ email: z.string().email() }) });
    const CreateUserOutput = z.object({ id: z.string(), email: z.string().email() });
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'POST',
            path: '/users',
            expose: true,
            schema: { input: CreateUserInput, output: { 201: CreateUserOutput } },
          },
          (ctx) => ({ id: 'u_1', email: ctx.validatedInput.body.email })
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);

    const created = doc.paths['/users'].post.responses['201'];
    expect(created.description).toBe('Created');
    expect(created.content['application/json'].schema).toMatchObject({
      type: 'object',
      properties: { id: { type: 'string' }, email: { type: 'string', format: 'email' } },
      required: ['id', 'email'],
    });
    expect(Object.keys(doc.paths['/users'].post.responses)).toEqual(['201']);
  });

  // @behaviour OAS-022
  test.each(TARGETS)('%s: no-body statuses are emitted without content, even with a schema', async (target) => {
    const Body = z.object({ id: z.string() });
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'DELETE',
            path: '/items/:id',
            expose: true,
            schema: { output: { 100: Body, 199: Body, 200: Body, 204: Body, 205: Body, 304: Body } },
          },
          () => null
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const responses = (await fetchValidDocument(app)).paths['/items/{id}'].delete.responses;

    expect(responses['204']).toEqual({ description: 'No Content' });
    expect(responses['205']).toEqual({ description: 'Reset Content' });
    expect(responses['304']).toEqual({ description: 'Not Modified' });
    expect(responses['100']).toEqual({ description: 'Continue' });
    expect(responses['199']).toEqual({ description: 'Informational Response' });
    expect(responses['200'].content['application/json'].schema).toMatchObject({ type: 'object' });
  });

  // @behaviour OAS-023
  test.each(TARGETS)('%s: numeric statuses, 1XX-5XX ranges and default get their descriptions', async (target) => {
    const Body = z.object({ message: z.string() });
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/statuses',
            expose: true,
            schema: {
              output: {
                200: Body,
                '202': Body,
                299: Body,
                399: Body,
                418: Body,
                499: Body,
                599: Body,
                '1XX': Body,
                '2XX': Body,
                '3XX': Body,
                '4XX': Body,
                '5XX': Body,
                default: Body,
              },
            },
          },
          ok
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const responses = (await fetchValidDocument(app)).paths['/statuses'].get.responses;
    const descriptions = Object.fromEntries(
      Object.entries(responses).map(([status, response]) => [status, (response as Json).description])
    );

    expect(descriptions).toEqual({
      200: 'OK',
      202: 'Accepted',
      299: 'Successful Response',
      399: 'Redirection',
      418: "I'm a teapot",
      499: 'Client Error',
      599: 'Server Error',
      '1XX': 'Informational Response',
      '2XX': 'Successful Response',
      '3XX': 'Redirection',
      '4XX': 'Client Error',
      '5XX': 'Server Error',
      default: 'Default response',
    });
    // Ranges and `default` carry their schema like any other status.
    for (const status of ['1XX', '4XX', 'default']) {
      expect(responses[status].content['application/json'].schema).toMatchObject({ type: 'object' });
    }
  });

  // @behaviour OAS-023
  test('a shorthand output schema is the 200 response; no output schema is a bare 200', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/short', expose: true, schema: { output: z.object({ n: z.number() }) } }, () => ({
          n: 1,
        })),
        route({ method: 'GET', path: '/none', expose: true }, ok),
        route({ method: 'GET', path: '/empty-map', expose: true, schema: { output: {} } }, ok),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/short'].get.responses).toEqual({
      200: {
        description: 'OK',
        content: { 'application/json': { schema: expect.objectContaining({ type: 'object' }) } },
      },
    });
    expect(doc.paths['/none'].get.responses).toEqual({ 200: { description: 'OK' } });
    expect(doc.paths['/empty-map'].get.responses).toEqual({ 200: { description: 'OK' } });
  });

  // The response media type follows the route's `responseContentType` (parameters dropped).
  test('responseContentType is the media type of the documented responses', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/report',
            expose: true,
            responseContentType: 'text/csv; charset=utf-8',
            schema: { output: { 200: z.string().meta({ title: 'Report', description: 'CSV rows.' }) } },
          },
          () => 'a,b'
        ),
      ],
      config: { development: true },
    });
    const operation = (await fetchValidDocument(app)).paths['/report'].get;

    expect(Object.keys(operation.responses['200'].content)).toEqual(['text/csv']);
    expect(operation).toMatchObject({ summary: 'Report', description: 'CSV rows.' });
  });
});

describe('path parameters', () => {
  // @behaviour OAS-026 OAS-024
  test('declared path parameters equal the template; an extra params property is dropped with a warning', async () => {
    await using app = await startApp({
      routes: [
        route(
          {
            method: 'GET',
            path: '/users/:id',
            expose: true,
            schema: {
              input: z.object({ params: z.object({ id: z.string().uuid(), extra: z.string().optional() }) }),
            },
          },
          ok
        ),
        // Nothing declared: every placeholder still becomes a required string path parameter.
        route({ method: 'GET', path: '/files/:name.:ext', expose: true }, ok),
      ],
      config: { development: true },
    });
    const doc = await fetchValidDocument(app);

    const user = doc.paths['/users/{id}'].get.parameters;
    expect(user).toEqual([
      { name: 'id', in: 'path', required: true, schema: expect.objectContaining({ type: 'string', format: 'uuid' }) },
    ]);
    expect(openapiWarnings(app)).toContainEqual(
      expect.stringContaining(
        '[OpenAPI] /users/:id: dropping path parameter "extra" because it is not declared in the path template "/users/{id}".'
      )
    );
    expect(doc.paths['/files/{name}.{ext}'].get.parameters).toEqual([
      { name: 'name', in: 'path', required: true, schema: { type: 'string' } },
      { name: 'ext', in: 'path', required: true, schema: { type: 'string' } },
    ]);
  });

  // @behaviour OAS-027 OAS-025
  test.each(TARGETS)('%s: greedy :name+ and * parameters are marked x-vector-greedy', async (target) => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/files/:path+', expose: true }, ok),
        route({ method: 'GET', path: '/assets/*', expose: true }, ok),
        route({ method: 'GET', path: '/mirror/*/to/*', expose: true }, ok),
        route(
          {
            method: 'GET',
            path: '/static/*',
            expose: true,
            schema: { input: z.object({ params: z.object({ wildcard: z.string() }) }) },
          },
          ok
        ),
        // Declared in schema.input: still marked, and the schema's own description stays on the schema.
        route(
          {
            method: 'GET',
            path: '/docs/:slug+/v/:rest+',
            expose: true,
            schema: {
              input: z.object({
                params: z.object({ slug: z.string(), rest: z.string().describe('Everything after /v/.') }),
              }),
            },
          },
          ok
        ),
      ],
      config: { development: true, openapi: { target } },
    });
    const doc = await fetchValidDocument(app);
    const greedy = 'Greedy path parameter; may contain "/".';
    const wildcard = 'Wildcard path segment; may be empty and may contain "/".';

    expect(doc.paths['/files/{path}'].get.parameters).toEqual([
      {
        name: 'path',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        'x-vector-greedy': true,
        description: greedy,
      },
    ]);
    expect(doc.paths['/assets/{wildcard}'].get.parameters).toEqual([
      {
        name: 'wildcard',
        in: 'path',
        required: true,
        schema: { type: 'string' },
        'x-vector-greedy': true,
        description: wildcard,
      },
    ]);
    expect(doc.paths['/mirror/{wildcard}/to/{wildcard2}'].get.parameters.map((p: Json) => p.name)).toEqual([
      'wildcard',
      'wildcard2',
    ]);
    expect(doc.paths['/static/{wildcard}'].get.parameters).toEqual([
      expect.objectContaining({ name: 'wildcard', 'x-vector-greedy': true, description: wildcard }),
    ]);
    const declared = doc.paths['/docs/{slug}/v/{rest}'].get.parameters;
    expect(declared).toEqual([
      expect.objectContaining({ name: 'slug', 'x-vector-greedy': true, description: greedy }),
      expect.objectContaining({
        name: 'rest',
        'x-vector-greedy': true,
        description: greedy,
        schema: { type: 'string', description: 'Everything after /v/.' },
      }),
    ]);
  });
});

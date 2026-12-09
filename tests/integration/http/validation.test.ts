// `schema.input` validation through a real server (docs/schema-validation.md, docs/routing.md "Error
// Handling", CHANGELOG.md). Written from the docs and the public API only. Apps set `development`
// explicitly, so the result does not depend on the NODE_ENV the tests run with.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type as arktype } from 'arktype';
import * as v from 'valibot';
import { z } from 'zod';
import { createResponse, route, type StandardSchemaV1 } from '../../../src/index';
import { routerMatrix, servedBy, startApp, type TestApp } from '../../harness';

/** A hand-written Standard Schema: only `~standard.version === 1` and `validate` (VALID-002). */
function standardSchema(validate: StandardSchemaV1['~standard']['validate']): StandardSchemaV1 {
  return { '~standard': { version: 1, vendor: 'test', validate } };
}

interface Issue {
  message: string;
  path: unknown;
  code?: string;
  raw?: unknown;
}

/** The `issues` of a 422 response. */
const issuesOf = async (res: Response) => ((await res.json()) as { issues: Issue[] }).issues;

/** ArkType's own issues for a failing `input`, in the documented 422 issue shape `{ message, path, code }`. */
function arktypeIssues(schema: (input: unknown) => unknown, input: unknown): Issue[] {
  const out = schema(input);
  if (!(out instanceof arktype.errors)) throw new Error(`expected ${JSON.stringify(input)} to fail`);
  return Array.from(out, ({ message, path, code }) => ({ message, path: [...path], code }));
}

/** Issue paths of a 422 response, e.g. `[['body', 'email']]`. */
const issuePaths = async (res: Response) => (await issuesOf(res)).map((issue) => issue.path);

const jsonPost = (body: unknown, headers: Record<string, string> = {}) => ({
  method: 'POST',
  body: JSON.stringify(body),
  headers: { 'content-type': 'application/json', ...headers },
});

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

describe('Standard Schema validators', () => {
  let app: TestApp;
  const runs = { users: 0, unvalidated: 0, rawUnvalidated: 0, async: 0 };
  const seen: { unvalidated?: unknown } = {};

  /** `{ body: { name } }` with a non-empty name, in each validator library. */
  const libraries = {
    zod: z.object({ body: z.object({ name: z.string().min(1) }) }),
    valibot: v.object({ body: v.object({ name: v.pipe(v.string(), v.minLength(1)) }) }),
    arktype: arktype({ body: { name: 'string > 0' } }),
  };

  beforeAll(async () => {
    app = await startApp({
      config: { development: false },
      routes: [
        ...Object.entries(libraries).map(([name, schema]) =>
          route({ method: 'POST', path: `/lib/${name}`, expose: true, schema: { input: schema } }, (ctx) => ({
            validated: ctx.validatedInput,
          }))
        ),
        route(
          {
            method: 'POST',
            path: '/array-result',
            expose: true,
            // An array without `issues` is not a Standard Schema result object.
            schema: { input: standardSchema(() => [] as never) },
          },
          () => 'never'
        ),
        route(
          {
            method: 'POST',
            path: '/minimal',
            expose: true,
            schema: { input: standardSchema(() => ({ value: { from: 'validator' } })) },
          },
          (ctx) => ({ validated: ctx.validatedInput })
        ),
        route(
          {
            method: 'POST',
            path: '/users',
            expose: true,
            schema: { input: z.object({ body: z.object({ email: z.string(), name: z.string() }) }) },
          },
          (ctx) => {
            runs.users += 1;
            return { body: ctx.validatedInput.body };
          }
        ),
        route(
          {
            method: 'POST',
            path: '/segments',
            expose: true,
            // Issue paths given as Standard Schema path segments ({ key }), not plain keys.
            schema: {
              input: standardSchema(() => ({
                issues: [{ message: 'Email is required', path: [{ key: 'body' }, { key: 'email' }] }],
              })),
            },
          },
          () => 'never'
        ),
        route(
          {
            method: 'POST',
            path: '/unvalidated',
            expose: true,
            validate: false,
            schema: { input: z.object({ body: z.object({ email: z.string() }) }) },
          },
          (ctx) => {
            runs.unvalidated += 1;
            seen.unvalidated = ctx.validatedInput;
            return { content: ctx.content };
          }
        ),
        route(
          {
            method: 'POST',
            path: '/orders/:id',
            expose: true,
            schema: {
              input: z.object({
                params: z.object({ id: z.coerce.number().int() }),
                query: z.object({ page: z.coerce.number().default(1), expand: z.coerce.boolean().optional() }),
                cookies: z.object({ session: z.string().transform((s) => s.toUpperCase()) }),
                body: z.object({ qty: z.number(), note: z.string().default('none') }),
              }),
            },
          },
          (ctx) => ({ validated: ctx.validatedInput })
        ),
        route(
          {
            method: 'GET',
            path: '/headers',
            expose: true,
            schema: { input: z.object({ headers: z.object({ 'x-api-key': z.literal('secret') }) }) },
          },
          (ctx) => ({ key: ctx.validatedInput.headers['x-api-key'] })
        ),
        route(
          {
            method: 'POST',
            path: '/payload',
            expose: true,
            // Records the sections of the payload a validator receives.
            schema: { input: standardSchema((value) => ({ value })) },
          },
          (ctx) => {
            const payload = ctx.validatedInput as Record<string, unknown>;
            return { sections: Object.keys(payload).sort(), payload };
          }
        ),
        route(
          {
            method: 'POST',
            path: '/only-params/:id',
            expose: true,
            schema: { input: z.object({ params: z.object({ id: z.string().regex(/^\d+$/) }) }) },
          },
          (ctx) => ({ id: ctx.validatedInput.params.id })
        ),
        route(
          {
            method: 'POST',
            path: '/raw-validated',
            expose: true,
            rawRequest: true,
            schema: { input: z.object({ query: z.object({ mode: z.enum(['a', 'b']) }) }) },
          },
          async (ctx) => ({ validated: ctx.validatedInput, text: await ctx.request.text() })
        ),
        route(
          {
            method: 'POST',
            path: '/raw-unvalidated',
            expose: true,
            rawRequest: true,
            validate: false,
            schema: { input: z.object({ query: z.object({ mode: z.enum(['a', 'b']) }) }) },
          },
          async (ctx) => {
            runs.rawUnvalidated += 1;
            return { text: await ctx.request.text() };
          }
        ),
        route(
          {
            method: 'POST',
            path: '/async',
            expose: true,
            schema: {
              input: standardSchema(async (value) => {
                // Resolve on a later turn of the event loop, not synchronously.
                await new Promise((resolve) => setImmediate(resolve));
                const body = (value as { body?: { ok?: boolean } }).body;
                return body?.ok
                  ? { value: { resolved: 'later' } }
                  : { issues: [{ message: 'not ok', path: ['body', 'ok'] }] };
              }),
            },
          },
          (ctx) => {
            runs.async += 1;
            return { validated: ctx.validatedInput };
          }
        ),
        route(
          {
            method: 'POST',
            path: '/thrown-issues/:style',
            expose: true,
            schema: {
              input: standardSchema((value) => {
                const issues = [{ message: 'Email is required', path: ['body', 'email'], code: 'required' }];
                const { style } = (value as { params: { style: string } }).params;
                // The array itself is what such a validator throws.
                // oxlint-disable-next-line no-throw-literal
                if (style === 'array') throw issues;
                if (style === 'cause') throw new Error('wrapped', { cause: { issues } });
                throw Object.assign(new Error('invalid'), { issues });
              }),
            },
          },
          () => 'never'
        ),
        route(
          {
            method: 'POST',
            path: '/odd-path',
            expose: true,
            // Path keys JSON cannot carry as they are: a symbol (a valid PropertyKey) and a bigint.
            schema: {
              input: standardSchema(() => ({
                issues: [
                  { message: 'odd', path: [{ key: 'body' }, Symbol('field'), 7, 10n as unknown as PropertyKey] },
                ],
              })),
            },
          },
          () => 'never'
        ),
        route(
          {
            method: 'POST',
            path: '/non-array-issues',
            expose: true,
            schema: {
              input: standardSchema(() => ({ issues: 'nope' }) as unknown as StandardSchemaV1.Result<unknown>),
            },
          },
          () => 'never'
        ),
        route(
          {
            method: 'POST',
            path: '/optional-body',
            expose: true,
            schema: { input: z.object({ body: z.object({ name: z.string() }).optional() }) },
          },
          (ctx) => ({ body: ctx.validatedInput.body ?? null })
        ),
        route(
          {
            method: 'POST',
            path: '/empty-issues',
            expose: true,
            schema: { input: standardSchema(() => ({ issues: [] })) },
          },
          () => 'never'
        ),
        route(
          {
            method: 'POST',
            path: '/no-issues-key',
            expose: true,
            schema: { input: standardSchema(() => ({ value: { accepted: true } })) },
          },
          (ctx) => ({ validated: ctx.validatedInput })
        ),
        route(
          {
            method: 'POST',
            path: '/undefined-issues',
            expose: true,
            // The Standard Schema `SuccessResult` shape with its optional `issues` key present.
            schema: { input: standardSchema(() => ({ value: { accepted: true }, issues: undefined })) },
          },
          (ctx) => ({ validated: ctx.validatedInput })
        ),
        route(
          {
            method: 'GET',
            path: '/output-map',
            expose: true,
            schema: { output: { 200: z.object({ ok: z.boolean() }), 404: z.object({ error: z.boolean() }) } },
          },
          () => ({ ok: true })
        ),
        route(
          {
            method: 'GET',
            path: '/output-shorthand',
            expose: true,
            schema: { output: z.object({ ok: z.boolean() }) },
          },
          () => ({ ok: true })
        ),
      ],
    });
  });
  afterAll(() => app.stop());

  // @behaviour VALID-001
  test.each(Object.keys(libraries))('a %s schema works as schema.input without adapters', async (library) => {
    const ok = await app.fetch(`/lib/${library}`, jsonPost({ name: 'Ada' }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ validated: { body: { name: 'Ada' } } });

    const bad = await app.fetch(`/lib/${library}`, jsonPost({ name: '' }));
    expect(bad.status).toBe(422);
  });

  // @behaviour VALID-001 VALID-005
  test.each(['zod', 'valibot'])('a %s failure keeps the validator issues, normalized', async (library) => {
    const bad = await app.fetch(`/lib/${library}`, jsonPost({ name: '' }));
    const [issue] = await issuesOf(bad);
    // `code` is the validator's own string code: zod has one, valibot does not (it has `type`).
    expect(issue).toMatchObject({ path: ['body', 'name'], message: expect.any(String) });
    expect(issue?.message).not.toBe('Invalid validation result');
  });

  // ArkType's case runs on both routers, in "ArkType results on both routers (VEC-138)" below.

  // VEC-138: reading `issues` first must not make an array without `issues` a success.
  // @behaviour VALID-003
  test('a validate result that is an array without issues answers 422', async () => {
    const res = await app.fetch('/array-result', jsonPost({}));
    expect(res.status).toBe(422);
  });

  // @behaviour VALID-002
  test('an object with only ~standard.version 1 and a validate function is accepted as a schema', async () => {
    const res = await app.fetch('/minimal', jsonPost({ ignored: true }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ validated: { from: 'validator' } });
  });

  // @behaviour VALID-003
  test('a failing schema.input answers 422 and the handler does not run', async () => {
    const before = runs.users;
    const res = await app.fetch('/users', jsonPost({ name: 'Ada' }));
    expect(res.status).toBe(422);
    expect(runs.users).toBe(before);

    const ok = await app.fetch('/users', jsonPost({ name: 'Ada', email: 'ada@example.com' }));
    expect(ok.status).toBe(200);
    expect(runs.users).toBe(before + 1);
  });

  // @behaviour VALID-004 VALID-005
  test('a 422 has the documented body, and each issue is { message, path, code } with an array path', async () => {
    const res = await app.fetch('/users', jsonPost({ name: 'Ada' }));
    const json = (await res.json()) as Record<string, unknown>;

    expect(json).toEqual({
      error: true,
      message: 'Validation failed',
      statusCode: 422,
      source: 'validation',
      target: 'input',
      issues: [{ message: expect.any(String), path: ['body', 'email'], code: expect.any(String) }],
      timestamp: expect.stringMatching(ISO_TIMESTAMP),
    });
    expect(Number.isNaN(Date.parse(String(json.timestamp)))).toBe(false);
  });

  // @behaviour VALID-005
  test('issue paths given as Standard Schema path segments are normalized to an array of keys', async () => {
    const res = await app.fetch('/segments', jsonPost({}));
    expect(res.status).toBe(422);
    const [issue] = await issuesOf(res);
    expect(issue).toMatchObject({ message: 'Email is required', path: ['body', 'email'] });
  });

  // @behaviour VALID-006
  test('outside development, issues carry no raw validator output', async () => {
    const res = await app.fetch('/users', jsonPost({ name: 'Ada' }));
    const [issue] = await issuesOf(res);
    expect(issue).not.toHaveProperty('raw');
  });

  // @behaviour VALID-007
  test('validate: false skips schema.input: the handler runs with input the schema would reject', async () => {
    const res = await app.fetch('/unvalidated', jsonPost({ email: 42 }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ content: { email: 42 } });
    expect(runs.unvalidated).toBe(1);
    // Not documented (spec question on VALID-007); observed: ctx.validatedInput is left unset.
    expect(seen.unvalidated).toBeUndefined();
  });

  // @behaviour VALID-008
  test('on success the validator output, with coercions, defaults and transforms, is ctx.validatedInput', async () => {
    const res = await app.fetch('/orders/17?expand=true', jsonPost({ qty: 3 }, { cookie: 'session=abc' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      validated: {
        params: { id: 17 },
        query: { page: 1, expand: true },
        cookies: { session: 'ABC' },
        body: { qty: 3, note: 'none' },
      },
    });
  });

  // @behaviour VALID-009
  test('the validated payload has params, query, headers, cookies and body', async () => {
    const res = await app.fetch('/payload?q=1', jsonPost({ b: 2 }, { cookie: 'c=3', 'x-h': '4' }));
    const json = (await res.json()) as { sections: string[]; payload: unknown };
    expect(json.sections).toEqual(['body', 'cookies', 'headers', 'params', 'query']);
    expect(json.payload).toMatchObject({
      params: {},
      query: { q: '1' },
      cookies: { c: '3' },
      body: { b: 2 },
      headers: { 'x-h': '4' },
    });
  });

  // @behaviour VALID-009
  test('a schema on headers can reject a request', async () => {
    const missing = await app.fetch('/headers');
    expect(missing.status).toBe(422);
    expect(await issuePaths(missing)).toEqual([['headers', 'x-api-key']]);

    const wrong = await app.fetch('/headers', { headers: { 'x-api-key': 'guess' } });
    expect(wrong.status).toBe(422);

    const ok = await app.fetch('/headers', { headers: { 'X-Api-Key': 'secret' } });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ key: 'secret' });
  });

  // @behaviour VALID-010
  test('a schema that defines only params passes whatever the query, cookies and body are', async () => {
    const res = await app.fetch('/only-params/7?anything=goes', jsonPost({ any: ['thing'] }, { cookie: 'x=y' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: '7' });

    const bad = await app.fetch('/only-params/seven', jsonPost({}));
    expect(bad.status).toBe(422);
    expect(await issuePaths(bad)).toEqual([['params', 'id']]);
  });

  // @behaviour VALID-011
  test('with rawRequest: true, schema.input still validates by default, and the handler still reads the body', async () => {
    const bad = await app.fetch('/raw-validated?mode=c', { method: 'POST', body: 'raw text' });
    expect(bad.status).toBe(422);
    expect(await issuePaths(bad)).toEqual([['query', 'mode']]);

    const ok = await app.fetch('/raw-validated?mode=a', { method: 'POST', body: 'raw text' });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ validated: { query: { mode: 'a' } }, text: 'raw text' });
  });

  // @behaviour VALID-012
  test('with rawRequest: true and validate: false, validation is skipped', async () => {
    const res = await app.fetch('/raw-unvalidated?mode=invalid', { method: 'POST', body: 'raw text' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: 'raw text' });
    expect(runs.rawUnvalidated).toBe(1);
  });

  // @behaviour VALID-013
  test('a validate that returns a Promise is awaited before the handler runs', async () => {
    const ok = await app.fetch('/async', jsonPost({ ok: true }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ validated: { resolved: 'later' } });

    const before = runs.async;
    const bad = await app.fetch('/async', jsonPost({ ok: false }));
    expect(bad.status).toBe(422);
    expect(await issuePaths(bad)).toEqual([['body', 'ok']]);
    expect(runs.async).toBe(before);
  });

  // @behaviour VALID-003 VALID-005
  test.each([
    'array',
    'error',
    'cause',
  ])('issues thrown by the validator (%s style) are a 422 with the normalized issues', async (style) => {
    const res = await app.fetch(`/thrown-issues/${style}`, jsonPost({}));
    expect(res.status).toBe(422);
    expect(await issuesOf(res)).toEqual([{ message: 'Email is required', path: ['body', 'email'], code: 'required' }]);
  });

  // @behaviour VALID-005
  test('every issue path segment is a string or a number, so the 422 body is always JSON', async () => {
    const res = await app.fetch('/odd-path', jsonPost({}));
    expect(res.status).toBe(422);
    const [issue] = await issuesOf(res);
    expect(issue?.path).toEqual(['body', 'Symbol(field)', 7, '10']);
  });

  // @behaviour VALID-010
  test('a POST without a body passes a schema whose body section is optional', async () => {
    const res = await app.fetch('/optional-body', { method: 'POST', headers: { 'content-type': 'application/json' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ body: null });
  });

  // @behaviour VALID-014
  test('a present but empty issues array is a failure: 422 with issues []', async () => {
    const res = await app.fetch('/empty-issues', jsonPost({}));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ message: 'Validation failed', statusCode: 422, issues: [] });

    // Under the same presence rule, an issues value that is not an array is never a success.
    const malformed = await app.fetch('/non-array-issues', jsonPost({}));
    expect(malformed.status).toBe(422);
  });

  // @behaviour VALID-015
  test.each([
    ['without an issues property', '/no-issues-key'],
    ['with issues: undefined', '/undefined-issues'],
  ])('a result %s is a success', async (_label, path) => {
    const res = await app.fetch(path, jsonPost({}));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ validated: { accepted: true } });
  });

  // @behaviour VALID-016
  test('schema.output as a status map or a shorthand schema is accepted at registration', async () => {
    // The app started with both routes registered; they serve normally.
    for (const path of ['/output-map', '/output-shorthand']) {
      const res = await app.fetch(path);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
  });
});

describe('raw validator output in development', () => {
  // @behaviour VALID-006
  test('in development each issue carries the raw validator output; outside it does not', async () => {
    const rawIssue = { message: 'Name is required', path: ['body', 'name'], vendorDetail: { rule: 'required' } };
    const routes = [
      route(
        {
          method: 'POST',
          path: '/check',
          expose: true,
          schema: { input: standardSchema(() => ({ issues: [rawIssue] })) },
        },
        () => 'never'
      ),
    ];

    await using dev = await startApp({ routes, config: { development: true } });
    const [devIssue] = await issuesOf(await dev.fetch('/check', jsonPost({})));
    expect(devIssue).toMatchObject({ message: 'Name is required', path: ['body', 'name'] });
    expect(devIssue?.raw).toMatchObject(rawIssue);

    await using prod = await startApp({ routes, config: { development: false } });
    const [prodIssue] = await issuesOf(await prod.fetch('/check', jsonPost({})));
    expect(prodIssue).toMatchObject({ message: 'Name is required', path: ['body', 'name'] });
    expect(prodIssue).not.toHaveProperty('raw');
  });
});

// VEC-138: a validator may print the failing value in an issue message. ArkType's root-level `.narrow()` prints
// the whole input, headers and cookies included, and an ArkType header or cookie check prints the value it got.
// Outside development such issues (empty path, or a path under `headers` or `cookies`) say "Invalid value".
describe('422 issue messages that could echo headers or cookies (VEC-138)', () => {
  const TOKEN = 'Bearer tok-7f3a91-secret';
  const SESSION = 'sess-c0ffee-secret';
  const credentials = { authorization: TOKEN, cookie: `session=${SESSION}` };

  const rootSchema = arktype({ body: 'object' }).narrow(() => false);
  const credentialSchema = arktype({ headers: { authorization: "'Bearer ok'" }, cookies: { session: "'ok'" } });
  const bodySchema = arktype({ body: { name: 'string > 0' } });
  /** ArkType's cross-field pattern: a root `.narrow()` that reports on `path` but prints the whole input. */
  const crossField = (path: string[]) =>
    arktype({ body: { password: 'string', confirm: 'string' } }).narrow(
      (d, ctx) => d.body.password === d.body.confirm || ctx.reject({ expected: 'identical to password', path })
    );
  const pipeError = arktype({ body: 'object' }).pipe((_d, ctx) =>
    ctx.error({ expected: 'a valid order', path: ['body'] })
  );
  /** A body issue that prints the `x-client-cert` header as JSON, as a validator printing its input does. */
  const printsCert = standardSchema((value) => {
    const cert = (value as { headers: Record<string, string> }).headers['x-client-cert'];
    return { issues: [{ message: `body must match the client (was ${JSON.stringify(cert)})`, path: ['body'] }] };
  });
  /**
   * An ArkType `.narrow()` on `cookies` that rejects on a body path, printing only the cookies. A root `.narrow()`
   * prints every header too, and the `host` header alone (always 8+ characters) already blanks that message.
   */
  const printsCookies = arktype({
    cookies: arktype({ session: 'string' }).narrow((_c, ctx) =>
      ctx.reject({ expected: 'a known session', path: ['body'] })
    ),
  });
  /** An ArkType check on the `x-k` header alone that rejects on a body path: it prints the value as a JSON string. */
  const printsHeader = arktype({
    headers: { 'x-k': arktype('string').narrow((_v, ctx) => ctx.reject({ expected: 'a known key', path: ['body'] })) },
  });
  /** Throws an issue on `headers.authorization` or `body` whose message is the bearer token. */
  const throwsToken = standardSchema((value) => {
    const { where } = (value as { params: { where: string } }).params;
    const path = where === 'headers' ? ['headers', 'authorization'] : ['body'];
    throw Object.assign(new Error('invalid'), { issues: [{ message: TOKEN, path }] });
  });
  /** Zod messages that hold no request value, so only the issue's path decides. */
  const zodRoot = z.object({}).refine(() => false, 'Never valid');
  const zodCredentials = z.object({
    headers: z.object({ 'x-api-key': z.literal('expected-key') }),
    cookies: z.object({ session: z.literal('ok') }),
  });
  const routes = Object.entries({
    'zod/root': zodRoot,
    'zod/credentials': zodCredentials,
    root: rootSchema,
    credentials: credentialSchema,
    body: bodySchema,
    'cross-field/body': crossField(['body', 'confirm']),
    'cross-field/query': crossField(['query', 'x']),
    'pipe-error': pipeError,
    'prints-cert': printsCert,
    'prints-cookies': printsCookies,
    'prints-header': printsHeader,
    'thrown/:where': throwsToken,
  }).map(([name, schema]) =>
    route({ method: 'POST', path: `/${name}`, expose: true, schema: { input: schema } }, () => 'never')
  );

  let prod: TestApp;
  let dev: TestApp;
  beforeAll(async () => {
    prod = await startApp({ routes, config: { development: false } });
    dev = await startApp({ routes, config: { development: true } });
  });
  afterAll(async () => {
    await Promise.all([prod.stop(), dev.stop()]);
  });

  /** The issues of a 422 whose body holds neither credential. */
  const credentialFreeIssues = async (res: Response) => {
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain(SESSION);
    return (JSON.parse(text) as { issues: Issue[] }).issues;
  };

  // @behaviour VALID-018
  test('outside development, a failure of the whole input keeps its path and code, not its message', async () => {
    const issues = await credentialFreeIssues(await prod.fetch('/root', jsonPost({}, credentials)));
    expect(issues).toEqual([{ message: 'Invalid value', path: [], code: 'predicate' }]);
  });

  // @behaviour VALID-018
  test('outside development, header and cookie issues keep their paths and codes, not their messages', async () => {
    const issues = await credentialFreeIssues(await prod.fetch('/credentials', jsonPost({}, credentials)));
    const own = arktypeIssues(credentialSchema, { headers: { authorization: TOKEN }, cookies: { session: SESSION } });
    expect(own).toHaveLength(2);
    expect(issues).toEqual(own.map((issue) => ({ ...issue, message: 'Invalid value' })));
  });

  // @behaviour VALID-018
  test('outside development, zod issues at the root or under headers or cookies say "Invalid value"', async () => {
    const root = await issuesOf(await prod.fetch('/zod/root', jsonPost({}, credentials)));
    const res = await prod.fetch('/zod/credentials', jsonPost({}, { ...credentials, 'x-api-key': 'wrong' }));
    expect([...root, ...(await issuesOf(res))].map(({ message, path }) => ({ message, path }))).toEqual([
      { message: 'Invalid value', path: [] },
      { message: 'Invalid value', path: ['headers', 'x-api-key'] },
      { message: 'Invalid value', path: ['cookies', 'session'] },
    ]);
  });

  // A root `.narrow()` or `.pipe()` failure reported on another path still prints the whole input.
  // @behaviour VALID-018
  test.each([
    ['a root .narrow() rejecting on body.confirm', '/cross-field/body', ['body', 'confirm']],
    ['a root .narrow() rejecting on query.x', '/cross-field/query', ['query', 'x']],
    ['a root .pipe() erroring on body', '/pipe-error', ['body']],
  ])('outside development, %s keeps its path, not a message with header or cookie values', async (_label, url, path) => {
    const res = await prod.fetch(url as string, jsonPost({ password: 'a', confirm: 'b' }, credentials));
    const issues = await credentialFreeIssues(res);
    expect(issues.map((issue) => ({ message: issue.message, path: issue.path }))).toEqual([
      { message: 'Invalid value', path },
    ]);
  });

  // @behaviour VALID-018
  test('outside development, a message holding a header value in its JSON-escaped form says "Invalid value"', async () => {
    const res = await prod.fetch('/prints-cert', jsonPost({}, { 'x-client-cert': 'Subject="CN=vault-7f3a91"' }));
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).not.toContain('vault-7f3a91');
    expect((JSON.parse(text) as { issues: Issue[] }).issues).toEqual([{ message: 'Invalid value', path: ['body'] }]);
  });

  // A lone string is printed JSON-escaped (one `\` becomes `\\`); a string inside an object, with its
  // backslashes doubled first (`\\\\`).
  // @behaviour VALID-018
  test.each([
    ['a header value with a backslash on its own', '/prints-header', { 'x-k': 'b\\SECRET-333' }, 'SECRET-333'],
    [
      'a cookie value with a backslash inside an object',
      '/prints-cookies',
      { cookie: 'session=sess\\c0ffee-9b1d' },
      'c0ffee-9b1d',
    ],
  ])('outside development, a message printing %s says "Invalid value"', async (_label, url, headers, secret) => {
    const res = await prod.fetch(url, jsonPost({}, headers));
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect((JSON.parse(text) as { issues: Issue[] }).issues).toMatchObject([
      { message: 'Invalid value', path: ['body'] },
    ]);
  });

  // @behaviour VALID-018
  test.each([
    ['headers', ['headers', 'authorization']],
    ['body', ['body']],
  ])('outside development, a thrown issue on %s whose message is the token says "Invalid value"', async (where, path) => {
    const issues = await credentialFreeIssues(await prod.fetch(`/thrown/${where}`, jsonPost({}, credentials)));
    expect(issues).toEqual([{ message: 'Invalid value', path }]);
  });

  // The message `body.name must be non-empty` contains each `x-field` value below: 7 characters do not count, 8 do.
  // @behaviour VALID-018
  test.each([
    ['7', 'keeps its message', 'non-emp', false],
    ['8', 'says "Invalid value"', 'non-empt', true],
  ])('outside development, a body issue containing a header value of %s characters %s', async (_n, _label, value, blanked) => {
    const res = await prod.fetch('/body', jsonPost({ name: '' }, { ...credentials, 'x-field': value as string }));
    const own = arktypeIssues(bodySchema, { body: { name: '' } });
    expect(await issuesOf(res)).toEqual(blanked ? own.map((issue) => ({ ...issue, message: 'Invalid value' })) : own);
  });

  // @behaviour VALID-018
  test('in development, a failure of the whole input keeps its message', async () => {
    const [issue] = await issuesOf(await dev.fetch('/root', jsonPost({}, credentials)));
    expect(issue).toMatchObject({ path: [], code: 'predicate' });
    expect(issue?.message).toContain('anonymous predicate');
  });
});

describe('validation on both routers', () => {
  for (const variant of routerMatrix('/items')) {
    // @behaviour VALID-003
    test(`${variant.name}: a failing schema.input answers 422 and the handler does not run`, async () => {
      let runs = 0;
      await using app = await startApp({
        config: { development: false },
        routes: [
          route(
            {
              method: 'GET',
              path: variant.route,
              expose: true,
              schema: { input: z.object({ query: z.object({ n: z.string().regex(/^\d+$/) }) }) },
            },
            (ctx) => {
              runs += 1;
              return createResponse(
                200,
                { n: ctx.validatedInput.query.n },
                { headers: { 'x-served-by': servedBy(ctx.request) } }
              );
            }
          ),
        ],
      });

      const bad = await app.fetch(`${variant.path('42')}?n=abc`, { method: variant.method });
      expect(bad.status).toBe(422);
      expect(runs).toBe(0);

      const ok = await app.fetch(`${variant.path('42')}?n=7`, { method: variant.method });
      expect(ok.status).toBe(200);
      expect(ok.headers.get('x-served-by')).toBe(variant.router);
      expect(runs).toBe(1);
    });
  }
});

// VEC-138: ArkType returns a failure as `ArkErrors`, an Array subclass that carries the Standard Schema `issues`.
// Those issues reach the 422 normalized like any validator's, e.g. `{ message: 'body.name must be non-empty',
// path: ['body', 'name'], code: 'minLength' }`, not one generic issue, and a valid output that happens to be an
// array is still a value. The bodies need POST, so each GET variant's route and path serve a POST route; HEAD
// has no body to carry issues (its 422 is covered by "validation on both routers" above).
describe('ArkType results on both routers (VEC-138)', () => {
  /** A non-empty `name` and non-empty `tags`. The output is the tags, so a valid result's value is an array. */
  const arktypeTags = arktype({ body: { name: 'string > 0', tags: arktype('string > 0').array() } }).pipe(
    ({ body }) => body.tags
  );

  for (const variant of routerMatrix('/tags').filter(({ method }) => method === 'GET')) {
    describe(variant.name, () => {
      let app: TestApp;
      beforeAll(async () => {
        app = await startApp({
          config: { development: false },
          routes: [
            route({ method: 'POST', path: variant.route, expose: true, schema: { input: arktypeTags } }, (ctx) =>
              createResponse(
                200,
                { validated: ctx.validatedInput },
                { headers: { 'x-served-by': servedBy(ctx.request) } }
              )
            ),
          ],
        });
      });
      afterAll(() => app.stop());

      // @behaviour VALID-001 VALID-005
      test.each([
        [{ name: '', tags: ['a'] }],
        [{ tags: ['a'] }],
        [{ name: 3, tags: ['a'] }],
        [[]],
        [{ name: '', tags: ['a', '', 3] }],
      ])('an arktype failure keeps the validator issues, normalized: %j', async (body: unknown) => {
        const res = await app.fetch(variant.path('t1'), jsonPost(body));
        expect(res.status).toBe(422);
        expect(await issuesOf(res)).toEqual(arktypeIssues(arktypeTags, { body }));
      });

      // @behaviour VALID-001
      test('an arktype schema whose output is an array hands that array to the handler', async () => {
        const res = await app.fetch(variant.path('t1'), jsonPost({ name: 'Ada', tags: ['a', 'b'] }));
        expect(res.status).toBe(200);
        expect(res.headers.get('x-served-by')).toBe(variant.router);
        expect(await res.json()).toEqual({ validated: ['a', 'b'] });
      });
    });
  }
});

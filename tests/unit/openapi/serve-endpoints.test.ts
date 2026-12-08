// Unit tests for the exported `OpenAPIEndpoints` contract (src/openapi/serve.ts): config
// normalization, the document / docs endpoints with their gzip + ETag caches, `docs.exposePaths`
// filtering with component pruning, reserved paths and the startup checks. The same promises are
// tested over HTTP at the integration layer (OAS-006..013, OAS-035..039, OAS-051..055, OAS-067),
// so these tests cite no unit-layer behaviour IDs; they pin the module contract the server relies on.
import { afterEach, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { DOCS_SECURITY_HEADERS, getOpenAPIDocAssets } from '../../../src/openapi/assets';
import { OpenAPIEndpoints, type OpenAPIRouteSource } from '../../../src/openapi/serve';
import {
  AuthKind,
  type OpenAPIOptions,
  type RouteOptions,
  type StandardJSONSchemaV1,
  type StandardSchemaV1,
} from '../../../src/types';
import { setUrlParser } from '../../../src/utils/url-parse';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);

type RouteDef = { method: string; path: string; options: RouteOptions };

/** A route source over a fixed (mutable) route list and route table. */
function source(routes: RouteDef[] = [], table: Record<string, unknown> = {}): OpenAPIRouteSource {
  return { getRouteDefinitions: () => routes, getRouteTable: () => table };
}

function route(method: string, path: string, options: Partial<RouteOptions> = {}): RouteDef {
  return { method, path, options: { method, path, expose: true, ...options } as RouteOptions };
}

/** A Standard Schema whose JSON Schema conversion returns `json` verbatim. */
function jsonSchema(json: Record<string, unknown>): StandardSchemaV1 & StandardJSONSchemaV1 {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value: unknown) => ({ value }),
      jsonSchema: { input: () => json, output: () => json },
    },
  };
}

function endpoints(openapi: OpenAPIOptions | boolean | undefined, routes: RouteDef[] = [], development = true) {
  return new OpenAPIEndpoints(openapi, development, source(routes));
}

function get(e: OpenAPIEndpoints, path: string, init: RequestInit = {}): Response | null {
  return e.tryHandleOpenAPIRequest(new Request(`http://localhost${path}`, init));
}

async function json(response: Response | null): Promise<Record<string, any>> {
  expect(response?.status).toBe(200);
  return (await (response as Response).json()) as Record<string, any>;
}

function expectDocsSecurityHeaders(response: Response): void {
  expect(Object.keys(DOCS_SECURITY_HEADERS).length).toBeGreaterThan(0);
  for (const [name, value] of Object.entries(DOCS_SECURITY_HEADERS)) {
    expect({ name, value: response.headers.get(name) }).toEqual({ name, value });
  }
  expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
}

afterEach(() => {
  setUrlParser(null);
});

describe('OpenAPIEndpoints config normalization', () => {
  test('a boolean enables or disables the document at /openapi.json with docs off and the 3.0 target', () => {
    for (const value of [true, false]) {
      expect(endpoints(value).config).toEqual({
        enabled: value,
        path: '/openapi.json',
        target: 'openapi-3.0',
        docs: { enabled: false, path: '/docs' },
      });
    }
  });

  test('enabled defaults to the development mode when the option is omitted', () => {
    expect(endpoints(undefined, [], true).config.enabled).toBe(true);
    expect(endpoints(undefined, [], false).config.enabled).toBe(false);
    expect(endpoints({}, [], false).config.enabled).toBe(false);
    expect(endpoints({ enabled: true }, [], false).config.enabled).toBe(true);
  });

  test('paths are trimmed, get a leading slash and lose trailing slashes; blank values use the default', () => {
    const cases: [string | undefined, string][] = [
      [undefined, '/openapi.json'],
      ['', '/openapi.json'],
      ['   ', '/openapi.json'],
      ['spec.json', '/spec.json'],
      ['  /api/spec.json/  ', '/api/spec.json'],
      ['/api/spec///', '/api/spec'],
      ['/', '/'],
      ['///', '/'],
    ];
    for (const [input, expected] of cases) {
      expect({ input, path: endpoints({ path: input }).config.path }).toEqual({ input, path: expected });
      const docsPath = endpoints({ docs: { enabled: true, path: input } }).config.docs.path;
      expect({ input, docsPath }).toEqual({ input, docsPath: input?.trim() ? expected : '/docs' });
    }
  });

  test('docs are enabled by `docs: true` or `docs: { enabled: true }` only', () => {
    expect(endpoints({ docs: true }).config.docs).toEqual({ enabled: true, path: '/docs', exposePaths: undefined });
    expect(endpoints({ docs: false }).config.docs.enabled).toBe(false);
    expect(endpoints({ docs: {} }).config.docs.enabled).toBe(false);
    expect(endpoints({ docs: { enabled: 'yes' as unknown as boolean } }).config.docs.enabled).toBe(false);
    expect(endpoints({ docs: { enabled: true } }).config.docs.enabled).toBe(true);
  });

  test('docs.exposePaths entries are trimmed and blank or non-string entries are dropped', () => {
    const docs = endpoints({
      docs: { enabled: true, exposePaths: [' /users* ', '', '   ', 42 as unknown as string, '/health'] },
    }).config.docs;
    expect(docs.exposePaths).toEqual(['/users*', '/health']);
  });

  test('every target outside openapi-3.0, draft-2020-12 and draft-07 throws, naming the valid ones', () => {
    for (const target of ['openapi-3.0', 'draft-2020-12', 'draft-07'] as const) {
      expect(endpoints({ target }).config.target).toBe(target);
    }
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }).filter((t) => !['openapi-3.0', 'draft-2020-12', 'draft-07'].includes(t)),
        (target) => {
          expect(() => endpoints({ target: target as OpenAPIOptions['target'] })).toThrow(
            `[OpenAPI] Invalid openapi.target "${target}"; expected one of: openapi-3.0, draft-2020-12, draft-07.`
          );
        }
      ),
      { numRuns }
    );
  });
});

describe('OpenAPIEndpoints document endpoint', () => {
  const routes = [route('GET', '/users'), route('POST', '/users')];

  test('serves nothing when disabled, and only answers GET and HEAD', () => {
    expect(get(endpoints(false, routes), '/openapi.json')).toBeNull();
    const e = endpoints(true, routes);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      expect({ method, response: get(e, '/openapi.json', { method }) }).toEqual({ method, response: null });
    }
    expect(get(e, '/other')).toBeNull();
  });

  test('GET returns the JSON document with an ETag, revalidation cache-control and Vary', async () => {
    const e = endpoints({ info: { title: 'Shop', version: '2.0.0' } }, routes);
    const response = get(e, '/openapi.json');
    expect(response?.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response?.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
    expect(response?.headers.get('vary')).toBe('accept-encoding');
    expect(response?.headers.get('etag')).toMatch(/^"[0-9a-f]+"$/);
    expect(response?.headers.get('content-security-policy')).toBeNull();
    const doc = await json(response);
    expect(doc.info).toMatchObject({ title: 'Shop', version: '2.0.0' });
    expect(Object.keys(doc.paths)).toEqual(['/users']);
  });

  test('gzip is used when Accept-Encoding allows it, with its own ETag and the same document', async () => {
    const e = endpoints(true, routes);
    const plain = get(e, '/openapi.json') as Response;
    const zipped = get(e, '/openapi.json', { headers: { 'accept-encoding': 'br, gzip' } }) as Response;
    expect(zipped.headers.get('content-encoding')).toBe('gzip');
    expect(zipped.headers.get('etag')).toBe(`${plain.headers.get('etag')?.slice(0, -1)}-gzip"`);
    const body = new Uint8Array(await zipped.arrayBuffer());
    expect(JSON.parse(new TextDecoder().decode(Bun.gunzipSync(body)))).toEqual(await plain.json());
    const refused = get(e, '/openapi.json', { headers: { 'accept-encoding': 'gzip;q=0' } }) as Response;
    expect(refused.headers.get('content-encoding')).toBeNull();
  });

  test('HEAD returns the GET status and headers with no body, gzip or not', async () => {
    const e = endpoints(true, routes);
    for (const headers of [{}, { 'accept-encoding': 'gzip' }] as Record<string, string>[]) {
      const getResponse = get(e, '/openapi.json', { headers }) as Response;
      const head = get(e, '/openapi.json', { method: 'HEAD', headers }) as Response;
      expect(head.status).toBe(200);
      expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(getResponse.headers));
      expect(await head.text()).toBe('');
    }
  });

  test('a matching If-None-Match (exact, weak, in a list or *) returns 304 with the ETag and no body', async () => {
    const e = endpoints(true, routes);
    for (const headers of [{}, { 'accept-encoding': 'gzip' }] as Record<string, string>[]) {
      const etag = (get(e, '/openapi.json', { headers }) as Response).headers.get('etag') as string;
      for (const ifNoneMatch of [etag, `W/${etag}`, `"other", ${etag}`, '*']) {
        const response = get(e, '/openapi.json', { headers: { ...headers, 'if-none-match': ifNoneMatch } });
        expect({ ifNoneMatch, status: response?.status }).toEqual({ ifNoneMatch, status: 304 });
        expect(response?.headers.get('etag')).toBe(etag);
        expect(response?.headers.get('cache-control')).toBe('public, max-age=0, must-revalidate');
        expect(await response?.text()).toBe('');
      }
      const stale = get(e, '/openapi.json', { headers: { ...headers, 'if-none-match': '"stale"' } });
      expect(stale?.status).toBe(200);
    }
  });

  test('the document is cached until invalidateOpenAPICaches(), then regenerated from the current routes', async () => {
    const list = [route('GET', '/users')];
    const e = new OpenAPIEndpoints(true, true, source(list));
    const first = get(e, '/openapi.json') as Response;
    list.push(route('GET', '/orders'));
    expect(Object.keys((await json(get(e, '/openapi.json'))).paths)).toEqual(['/users']);
    e.invalidateOpenAPICaches();
    const next = get(e, '/openapi.json') as Response;
    expect(next.headers.get('etag')).not.toBe(first.headers.get('etag'));
    expect(Object.keys((await json(next)).paths).sort()).toEqual(['/orders', '/users']);
  });

  test('handleReservedPath answers a known pathname without parsing the URL', async () => {
    const e = endpoints(true, routes);
    let parses = 0;
    setUrlParser((url) => {
      parses += 1;
      return new URL(url);
    });
    const response = e.handleReservedPath('/openapi.json', new Request('http://localhost/openapi.json'));
    expect(Object.keys((await json(response)).paths)).toEqual(['/users']);
    expect(parses).toBe(0);
  });

  test('a request URL that cannot be parsed is not handled', () => {
    const e = endpoints(true, routes);
    setUrlParser(() => {
      throw new TypeError('Invalid URL');
    });
    expect(get(e, '/openapi.json')).toBeNull();
  });
});

describe('OpenAPIEndpoints docs endpoints', () => {
  test('docs paths are not served while the docs UI is disabled', () => {
    const e = endpoints(true, [route('GET', '/users')]);
    expect(get(e, '/docs')).toBeNull();
    expect(get(e, '/docs/openapi.json')).toBeNull();
  });

  test('GET /docs serves cached HTML titled from info.title (default "Vector API") with the docs security headers', async () => {
    for (const [info, title] of [
      [{ title: 'Shop API' }, 'Shop API'],
      [{ title: '' }, 'Vector API'],
      [undefined, 'Vector API'],
    ] as const) {
      const e = endpoints({ docs: true, info }, [route('GET', '/users')]);
      const response = get(e, '/docs') as Response;
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
      expectDocsSecurityHeaders(response);
      const html = await response.text();
      expect(html).toContain(`<title>${title}</title>`);
      expect(html).toContain('/docs/openapi.json');
      // Served from the cache: the same ETag and bytes on the next request.
      const again = get(e, '/docs') as Response;
      expect(again.headers.get('etag')).toBe(response.headers.get('etag'));
      expect(await again.text()).toBe(html);
    }
  });

  test('the docs page loads its document from <docs.path>/openapi.json, or /openapi.json for docs.path "/"', async () => {
    const e = endpoints({ path: '/spec.json', docs: { enabled: true, path: '/reference' } }, [route('GET', '/a')]);
    const docsDoc = get(e, '/reference/openapi.json') as Response;
    expectDocsSecurityHeaders(docsDoc);
    expect(Object.keys((await json(docsDoc)).paths)).toEqual(['/a']);
    expect(await (get(e, '/reference') as Response).text()).toContain('/reference/openapi.json');

    const root = endpoints({ path: '/spec.json', docs: { enabled: true, path: '/' } }, [route('GET', '/a')]);
    expect(Object.keys((await json(get(root, '/openapi.json'))).paths)).toEqual(['/a']);
    expect(await (get(root, '/') as Response).text()).toContain('/openapi.json');
  });

  test('versioned docs assets are served under the reserved asset paths', () => {
    const e = endpoints({ docs: true });
    const css = getOpenAPIDocAssets().find((asset) => asset.path.endsWith('/docs.css'));
    expect(css).toBeDefined();
    const response = get(e, css?.path as string);
    expect(response?.status).toBe(200);
    expect(response?.headers.get('content-type')).toContain('text/css');
  });
});

describe('OpenAPIEndpoints docs.exposePaths', () => {
  const userSchema = jsonSchema({
    $ref: '#/$defs/User',
    $defs: {
      User: {
        type: 'object',
        properties: {
          address: { $ref: '#/$defs/Address' },
          pet: {
            type: 'object',
            discriminator: {
              propertyName: 'kind',
              // Mapping values are not `$ref`s: only one naming an existing component keeps it. The
              // rest (an unknown component, a non-component pointer, a bare component prefix, a
              // non-string) keep nothing.
              mapping: {
                dog: '#/components/schemas/get__users_200_Dog/properties/kind',
                missing: '#/components/schemas/NoSuchSchema',
                stale: '#/$defs/Dog',
                empty: '#/components/schemas/',
                odd: 7,
              },
            },
          },
        },
      },
      Address: { type: 'object', properties: { city: { type: 'string' } } },
      Dog: { type: 'object', properties: { kind: { type: 'string' } } },
    },
  });
  const orderSchema = jsonSchema({ $ref: '#/$defs/Order', $defs: { Order: { type: 'object' } } });
  const routes = [
    route('GET', '/users', { auth: AuthKind.HttpBearer, schema: { output: { 200: userSchema } } }),
    route('GET', '/users/:id', { auth: AuthKind.HttpBearer }),
    route('GET', '/orders', { auth: AuthKind.ApiKey, schema: { output: { 200: orderSchema } } }),
    route('GET', '/v1/health'),
  ];

  async function docsDocument(exposePaths: string[] | undefined) {
    const e = endpoints({ docs: { enabled: true, exposePaths } }, routes);
    return { docs: await json(get(e, '/docs/openapi.json')), full: await json(get(e, '/openapi.json')) };
  }

  test('without exposePaths (or with []) the docs document is the full document', async () => {
    for (const exposePaths of [undefined, []]) {
      const { docs, full } = await docsDocument(exposePaths);
      expect(docs).toEqual(full);
    }
  });

  test('entries match path keys exactly, or with `*` matching any characters', async () => {
    const cases: [string[], string[]][] = [
      [['/users*'], ['/users', '/users/{id}']],
      [['/users'], ['/users']],
      [['*/health'], ['/v1/health']],
      [
        ['/orders', '/v1/*'],
        ['/orders', '/v1/health'],
      ],
      [['/users.'], []],
      [['/nothing*'], []],
    ];
    for (const [exposePaths, expected] of cases) {
      const { docs, full } = await docsDocument(exposePaths);
      expect({ exposePaths, paths: Object.keys(docs.paths) }).toEqual({ exposePaths, paths: expected });
      // /openapi.json is never filtered.
      expect(Object.keys(full.paths)).toEqual(['/users', '/users/{id}', '/orders', '/v1/health']);
    }
  });

  test('components keep only the schemas and security schemes the kept operations reach', async () => {
    const users = (await docsDocument(['/users'])).docs.components;
    // User by $ref, Address through User, Dog through the discriminator mapping; Order is dropped.
    expect(Object.keys(users.schemas).sort()).toEqual([
      'get__users_200_Address',
      'get__users_200_Dog',
      'get__users_200_User',
    ]);
    expect(Object.keys(users.securitySchemes)).toEqual(['bearerAuth']);

    const orders = (await docsDocument(['/orders'])).docs.components;
    expect(Object.keys(orders.schemas)).toEqual(['get__orders_200_Order']);
    expect(Object.keys(orders.securitySchemes)).toEqual(['apiKeyAuth']);
  });

  test('components are removed when the kept operations reach none of them', async () => {
    for (const exposePaths of [['/v1/health'], ['/missing']]) {
      const { docs, full } = await docsDocument(exposePaths);
      expect(docs.components).toBeUndefined();
      expect(Object.keys(full.components.schemas).length).toBeGreaterThan(0);
    }
    // A document without components stays without them.
    const bare = endpoints({ docs: { enabled: true, exposePaths: ['/a'] } }, [route('GET', '/a'), route('GET', '/b')]);
    const bareDocs = await json(get(bare, '/docs/openapi.json'));
    expect(Object.keys(bareDocs.paths)).toEqual(['/a']);
    expect(bareDocs.components).toBeUndefined();
    // Only a security scheme survives when the kept route has auth but no schema.
    const { docs } = await docsDocument(['/users/*']);
    expect(docs.components).toEqual({ securitySchemes: { bearerAuth: expect.any(Object) } });
  });
});

describe('OpenAPIEndpoints reserved paths and startup checks', () => {
  test('reserves nothing when disabled, the document path when enabled, and the docs and asset paths with docs', () => {
    expect([...endpoints(false).getReservedOpenAPIPaths()]).toEqual([]);
    expect([...endpoints(true).getReservedOpenAPIPaths()]).toEqual(['/openapi.json']);
    const reserved = endpoints({ docs: true }).getReservedOpenAPIPaths();
    expect(reserved.has('/openapi.json')).toBe(true);
    expect(reserved.has('/docs')).toBe(true);
    expect(reserved.has('/docs/openapi.json')).toBe(true);
    for (const asset of getOpenAPIDocAssets()) {
      expect(reserved.has(asset.path)).toBe(true);
      if (asset.unversionedPath) expect(reserved.has(asset.unversionedPath)).toBe(true);
    }
  });

  test('routes and static responses on reserved paths are conflicts that fail startup with one message', () => {
    const table = { '/docs': new Response('static'), '/docs/openapi.json': () => new Response('handler') };
    const e = new OpenAPIEndpoints(
      { docs: true },
      true,
      source([route('GET', '/openapi.json'), route('POST', '/docs/openapi.json'), route('GET', '/free')], table)
    );
    const conflicts = e.findReservedOpenAPIPathConflicts();
    expect(conflicts).toEqual(['GET /openapi.json', 'POST /docs/openapi.json', 'STATIC /docs']);
    const message =
      'OpenAPI reserved path conflict: GET /openapi.json, POST /docs/openapi.json, STATIC /docs. ' +
      'Change your route path(s) or reconfigure openapi.path/docs.path.';
    expect(e.formatReservedOpenAPIPathConflictMessage(conflicts)).toBe(message);
    expect(() => e.validateReservedOpenAPIPaths()).toThrow(message);
    expect(() => e.validateAtStartup()).toThrow(message);
  });

  test('nothing is reserved or checked at startup while OpenAPI is disabled', () => {
    const e = new OpenAPIEndpoints(false, true, source([route('GET', '/openapi.json')]));
    expect(e.findReservedOpenAPIPathConflicts()).toEqual([]);
    expect(() => e.validateReservedOpenAPIPaths()).not.toThrow();
    expect(() => e.validateAtStartup()).not.toThrow();
  });

  test('startup fails when openapi.path equals docs.path', () => {
    const e = endpoints({ path: '/reference/', docs: { enabled: true, path: 'reference' } });
    expect(() => e.validateAtStartup()).toThrow(
      '[OpenAPI] openapi.path and docs.path are both "/reference", so the docs page would be unreachable; give them different values.'
    );
    // Allowed when the docs UI is off.
    expect(() => endpoints({ path: '/docs', docs: false }).validateAtStartup()).not.toThrow();
  });

  test('startup fails when openapi.path is the docs document path while exposePaths filters it', () => {
    const filtered = endpoints({ path: '/docs/openapi.json', docs: { enabled: true, exposePaths: ['/a'] } });
    expect(() => filtered.validateAtStartup()).toThrow(
      '[OpenAPI] openapi.path "/docs/openapi.json" is where the docs page (docs.path "/docs") loads its document, so docs.exposePaths would not filter it; change openapi.path or docs.path.'
    );
    // Without exposePaths both serve the same document, so it is allowed.
    expect(() => endpoints({ path: '/docs/openapi.json', docs: true }).validateAtStartup()).not.toThrow();
  });

  test('startup generates the document, so a generation error fails startup', () => {
    const e = endpoints(true, [
      route('GET', '/a', { schema: { operationId: 'same' } }),
      route('GET', '/b', { schema: { operationId: 'same' } }),
    ]);
    expect(() => e.validateAtStartup()).toThrow('Duplicate schema.operationId "same"');
  });

  test('a route on a reserved path is left out of the document', async () => {
    const e = endpoints({ docs: true }, [route('GET', '/openapi.json'), route('GET', '/docs'), route('GET', '/ok')]);
    expect(Object.keys((await json(get(e, '/openapi.json'))).paths)).toEqual(['/ok']);
    const noDocs = endpoints(true, [route('GET', '/openapi.json'), route('GET', '/docs')]);
    expect(Object.keys((await json(get(noDocs, '/openapi.json'))).paths)).toEqual(['/docs']);
  });
});

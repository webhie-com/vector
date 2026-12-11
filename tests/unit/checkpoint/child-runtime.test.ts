import { describe, expect, it } from 'bun:test';
import {
  checkpointForbiddenResponse,
  collectDeclaredRoutes,
  createCheckpointRouteHandler,
  createCheckpointRouter,
  isCheckpointRequestAuthorized,
  isRouteDefinition,
  isRouteGroup,
  parseCheckpointMaxRequestBodySizeEnv,
  readCheckpointMaxRequestBodySize,
  registerCheckpointModule,
  resolveCheckpointAsset,
} from '../../../src/checkpoint/child-runtime';
import {
  CHECKPOINT_AUTH_HEADER,
  CHECKPOINT_CONTEXT_FRAME_HEADER,
  CHECKPOINT_CONTEXT_HEADER,
  CHECKPOINT_ROUTE_HEADER,
  MAX_CONTEXT_FRAME_BYTES,
} from '../../../src/checkpoint/forwarder';
import { ConfigurationError } from '../../../src/errors';
import { route, routeGroup } from '../../../src/http';
import { ROUTE_GROUP_KIND } from '../../../src/types';
import { setLogSink } from '../../../src/utils/logger';

const echoHandler = createCheckpointRouteHandler({ method: 'POST', path: '/echo' }, async (ctx: any) =>
  Response.json({
    content: ctx.content,
    metadata: ctx.metadata,
    authUser: ctx.authUser ?? null,
  })
);

function frameStream(frame: Uint8Array, body: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> {
  const payload = new Uint8Array(frame.byteLength + body.byteLength);
  payload.set(frame, 0);
  payload.set(body, frame.byteLength);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= payload.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(payload.subarray(offset, Math.min(offset + chunkSize, payload.byteLength)));
      offset += chunkSize;
    },
  });
}

function framedRequest(frame: Uint8Array, body: Uint8Array, chunkSize = Number.POSITIVE_INFINITY): Request {
  return new Request('http://localhost/echo', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'content-length': String(frame.byteLength + body.byteLength),
      [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
    },
    body: frameStream(frame, body, chunkSize) as any,
    duplex: 'half',
  } as any);
}

describe('checkpoint child runtime frame split', () => {
  const frame = new TextEncoder().encode(JSON.stringify({ metadata: { src: 'probe' }, authUser: { id: 7 } }));
  const body = new TextEncoder().encode(JSON.stringify({ n: 42 }));

  it('delivers frame context when the frame ends exactly at a chunk boundary', async () => {
    const response = await echoHandler(framedRequest(frame, body, frame.byteLength));
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.content).toEqual({ n: 42 });
    expect(json.metadata).toEqual({ src: 'probe' });
    expect(json.authUser).toEqual({ id: 7 });
  });

  it('accumulates frame bytes across many small reads (byte-at-a-time)', async () => {
    const response = await echoHandler(framedRequest(frame, body, 1));
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.content).toEqual({ n: 42 });
    expect(json.metadata).toEqual({ src: 'probe' });
    expect(json.authUser).toEqual({ id: 7 });
  });

  it('delivers frame context when frame and body share the first chunk', async () => {
    const response = await echoHandler(framedRequest(frame, body, frame.byteLength + body.byteLength));
    expect(response.status).toBe(200);
    const json = (await response.json()) as any;
    expect(json.content).toEqual({ n: 42 });
    expect(json.metadata).toEqual({ src: 'probe' });
  });

  it('streams the original bytes unmodified after the frame (binary-safe leftover)', async () => {
    expect.hasAssertions();
    const binary = new Uint8Array([0x00, 0xff, 0x1f, 0x8b, 0x0d, 0x0a, 0x2d, 0x2d]);
    const jsonFrame = new TextEncoder().encode('{}');
    const request = new Request('http://localhost/echo', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(jsonFrame.byteLength + binary.byteLength),
        [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(jsonFrame.byteLength),
      },
      body: frameStream(jsonFrame, binary, 3) as any,
      duplex: 'half',
    } as any);

    const handler = createCheckpointRouteHandler(
      { method: 'POST', path: '/echo', rawRequest: false },
      async (ctx: any) => {
        const bytes = new Uint8Array(await ctx.request.clone().arrayBuffer());
        return Response.json({
          hex: Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(','),
          declaredLength: ctx.request.headers.get('content-length'),
        });
      }
    );

    const json = (await handler(request).then((r) => r.json())) as any;
    expect(json.hex).toBe('00,ff,1f,8b,0d,0a,2d,2d');
    expect(json.declaredLength).toBe('8');
  });
});

describe('checkpoint child runtime module registration', () => {
  it('isRouteDefinition rejects non-definition values', () => {
    expect(isRouteDefinition(null)).toBe(false);
    expect(isRouteDefinition({})).toBe(false);
    expect(isRouteDefinition('route')).toBe(false);
    expect(isRouteDefinition({ entry: {}, options: {}, handler: 'not-a-function' })).toBe(false);
    expect(isRouteDefinition({ entry: {}, options: null, handler: () => {} })).toBe(false);
    expect(isRouteDefinition({ entry: { method: 'GET', path: '/x' }, options: {}, handler: () => {} })).toBe(false);
    expect(isRouteDefinition({ entry: {}, options: { method: 123, path: '/x' }, handler: () => {} })).toBe(false);
    expect(
      isRouteDefinition({
        entry: { method: 'GET', path: '/x' },
        options: { method: 'GET', path: '/x' },
        handler: () => {},
      })
    ).toBe(true);
  });

  it('registerCheckpointModule registers definitions and skips default functions', () => {
    const table: Record<string, Record<string, (req: Request) => Response>> = {};
    registerCheckpointModule(table, {
      get: {
        entry: { method: 'GET', path: '/thing' },
        options: { method: 'GET', path: '/thing' },
        handler: async () => ({ ok: true }),
      },
      post: {
        entry: { method: 'post', path: '/thing' },
        options: { method: 'post', path: '/thing' },
        handler: async () => ({ created: true }),
      },
      default: () => undefined,
      notARoute: { entry: {}, options: {} },
    });

    expect(Object.keys(table['/thing']!).sort()).toEqual(['GET', 'POST']);
    expect(typeof table['/thing']!.GET).toBe('function');
    expect(typeof table['/thing']!.POST).toBe('function');
  });

  it('collectDeclaredRoutes lists the declared { method, path } of every definition export', () => {
    const routes = collectDeclaredRoutes({
      first: {
        entry: { method: 'GET', path: '/one' },
        options: { method: 'GET', path: '/one' },
        handler: () => undefined,
      },
      second: {
        entry: { method: 'post', path: '/two' },
        options: { method: 'post', path: '/two' },
        handler: () => undefined,
      },
      notARoute: 42,
    });
    expect(routes).toEqual([
      { method: 'GET', path: '/one' },
      { method: 'post', path: '/two' },
    ]);
  });

  it('isRouteGroup duck-types route groups and rejects non-groups', () => {
    const r = route({ method: 'GET', path: '/g' }, () => ({ ok: true }));
    expect(isRouteGroup(routeGroup([r]))).toBe(true);
    expect(isRouteGroup({ kind: ROUTE_GROUP_KIND, routes: [r] })).toBe(true);
    expect(isRouteGroup(r)).toBe(false);
    expect(isRouteGroup([])).toBe(false);
    expect(isRouteGroup(null)).toBe(false);
    expect(isRouteGroup(undefined)).toBe(false);
    expect(isRouteGroup({ kind: 'wrong', routes: [] })).toBe(false);
    expect(isRouteGroup({ kind: ROUTE_GROUP_KIND, routes: 'bad' })).toBe(false);
  });

  it('registerCheckpointModule and collectDeclaredRoutes expand named, default, and duck-typed route groups and warn on invalid members', async () => {
    const table: Record<string, Record<string, (req: Request) => Response | Promise<Response>>> = {};
    const moduleNamespace = {
      graphql: routeGroup([
        route({ method: 'GET', path: '/graphql' }, () => ({ method: 'GET' })),
        route({ method: 'post', path: '/graphql' }, () => ({ method: 'POST' })),
      ]),
      default: {
        kind: ROUTE_GROUP_KIND,
        routes: [
          route({ method: 'PUT', path: '/duck' }, () => ({ method: 'PUT' })),
          null,
          { entry: {}, options: { method: 'GET' }, handler: () => ({}) },
        ],
      },
      plain: route({ method: 'GET', path: '/plain' }, () => ({ plain: true })),
    };

    const warnings: string[] = [];
    const previousLevel = process.env.VECTOR_LOG_LEVEL;
    process.env.VECTOR_LOG_LEVEL = 'warn';
    setLogSink({
      debug: () => {},
      info: () => {},
      warn: (message) => {
        warnings.push(message);
      },
      error: () => {},
    });

    try {
      registerCheckpointModule(table, moduleNamespace);
    } finally {
      setLogSink(null);
      if (previousLevel === undefined) {
        delete process.env.VECTOR_LOG_LEVEL;
      } else {
        process.env.VECTOR_LOG_LEVEL = previousLevel;
      }
    }

    expect(warnings).toHaveLength(2);
    expect(warnings.every((msg) => msg.includes('default'))).toBe(true);
    expect(Object.keys(table['/graphql']!).sort()).toEqual(['GET', 'POST']);
    expect(Object.keys(table['/duck']!)).toEqual(['PUT']);
    expect(Object.keys(table['/plain']!)).toEqual(['GET']);

    expect(await (await table['/graphql']!.GET!(new Request('http://localhost/graphql'))).json()).toEqual({
      method: 'GET',
    });
    expect(
      await (await table['/graphql']!.POST!(new Request('http://localhost/graphql', { method: 'POST' }))).json()
    ).toEqual({
      method: 'POST',
    });
    expect(await (await table['/duck']!.PUT!(new Request('http://localhost/duck', { method: 'PUT' }))).json()).toEqual({
      method: 'PUT',
    });

    expect(collectDeclaredRoutes(moduleNamespace)).toEqual([
      { method: 'GET', path: '/graphql' },
      { method: 'post', path: '/graphql' },
      { method: 'PUT', path: '/duck' },
      { method: 'GET', path: '/plain' },
    ]);
  });

  it('frame request without content-length leaves the header absent on ctx.request', async () => {
    expect.hasAssertions();
    const frame = new TextEncoder().encode('{}');
    let declared: string | null = 'unset';
    const handler = createCheckpointRouteHandler({ method: 'POST', path: '/p' }, async (ctx: any) => {
      declared = ctx.request.headers.get('content-length');
      await ctx.request.text();
      return { ok: true };
    });
    const request = new Request('http://localhost/p', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
      },
      body: frameStream(frame, new TextEncoder().encode('body'), 1) as any,
      duplex: 'half',
    } as any);

    expect((await handler(request)).status).toBe(200);
    expect(declared).toBeNull();
  });

  it('rejects malformed non-integer frame header lengths with 400 without reading the body', async () => {
    const handler = createCheckpointRouteHandler({ method: 'POST', path: '/g' }, async (ctx: any) =>
      Response.json({ metadata: ctx.metadata })
    );

    for (const invalid of ['', '1e3', '1 2', '-1', '1.5', 'abc', '0x10']) {
      let reads = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads += 1;
            controller.enqueue(new TextEncoder().encode('{}'));
            controller.close();
          },
        },
        { highWaterMark: 0 }
      );
      const request = new Request('http://localhost/g', {
        method: 'POST',
        headers: { [CHECKPOINT_CONTEXT_FRAME_HEADER]: invalid },
        body: body as any,
        duplex: 'half',
      } as any);

      const response = await handler(request);
      expect(response.status).toBe(400);
      expect(reads).toBe(0);
      expect(request.bodyUsed).toBe(false);
      expect(body.locked).toBe(false);
    }

    // Fetch `Headers` trims outer whitespace, so also verify `parseFrameLength` rejects untrimmed `' 12 '`.
    const untrimmedRequest = {
      url: 'http://localhost/g',
      method: 'POST',
      headers: {
        get: (name: string) => (name.toLowerCase() === CHECKPOINT_CONTEXT_FRAME_HEADER ? ' 12 ' : null),
      },
      body: null,
    } as unknown as Request;
    expect((await handler(untrimmedRequest)).status).toBe(400);
  });

  it('rejects context frame lengths exceeding MAX_CONTEXT_FRAME_BYTES with 413 before buffering stream chunks', async () => {
    const handler = createCheckpointRouteHandler({ method: 'POST', path: '/oversized-frame' }, async () => ({
      ok: true,
    }));

    for (const declared of [String(MAX_CONTEXT_FRAME_BYTES + 1), '999999999999999999999999']) {
      let reads = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            reads += 1;
            controller.enqueue(new Uint8Array(1024));
            controller.close();
          },
        },
        { highWaterMark: 0 }
      );
      const request = new Request('http://localhost/oversized-frame', {
        method: 'POST',
        headers: { [CHECKPOINT_CONTEXT_FRAME_HEADER]: declared },
        body: body as any,
        duplex: 'half',
      } as any);

      const response = await handler(request);
      expect(response.status).toBe(413);
      expect(reads).toBe(0);
      expect(request.bodyUsed).toBe(false);
      expect(body.locked).toBe(false);
      expect(await response.json()).toMatchObject({
        error: true,
        message: 'Checkpoint context frame too large',
        statusCode: 413,
      });
    }
  });

  it('malformed frame JSON degrades to an empty context without touching the body', async () => {
    const frame = new TextEncoder().encode('not-json');
    const handler = createCheckpointRouteHandler({ method: 'POST', path: '/m' }, async (ctx: any) =>
      Response.json({ content: ctx.content, metadata: ctx.metadata })
    );
    const request = new Request('http://localhost/m', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(frame.byteLength + 9),
        [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
      },
      body: frameStream(frame, new TextEncoder().encode('{"a":1}'), 2) as any,
      duplex: 'half',
    } as any);

    const json = (await handler(request).then((r) => r.json())) as any;
    expect(json).toEqual({ content: { a: 1 }, metadata: {} });
  });
});

describe('checkpoint child runtime context auth (CKPT-10)', () => {
  const secret = 'a'.repeat(64);

  it('isCheckpointRequestAuthorized requires the exact secret regardless of length', () => {
    expect(isCheckpointRequestAuthorized(new Request('http://localhost/x'), secret)).toBe(false);
    expect(
      isCheckpointRequestAuthorized(
        new Request('http://localhost/x', { headers: { [CHECKPOINT_AUTH_HEADER]: 'x' } }),
        secret
      )
    ).toBe(false);
    expect(
      isCheckpointRequestAuthorized(
        new Request('http://localhost/x', { headers: { [CHECKPOINT_AUTH_HEADER]: secret.slice(0, 63) } }),
        secret
      )
    ).toBe(false);
    expect(
      isCheckpointRequestAuthorized(
        new Request('http://localhost/x', { headers: { [CHECKPOINT_AUTH_HEADER]: `${secret}b` } }),
        secret
      )
    ).toBe(false);
    expect(
      isCheckpointRequestAuthorized(
        new Request('http://localhost/x', { headers: { [CHECKPOINT_AUTH_HEADER]: secret } }),
        secret
      )
    ).toBe(true);
  });

  it('an unset secret authorizes every request (legacy bundles spawned without env)', () => {
    expect(isCheckpointRequestAuthorized(new Request('http://localhost/x'), null)).toBe(true);
  });

  it('checkpointForbiddenResponse is a JSON 403 without secret details', async () => {
    const response = checkpointForbiddenResponse();
    expect(response.status).toBe(403);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({ error: true, message: 'Forbidden', statusCode: 403 });
  });

  it('ctx.request never exposes x-vector-checkpoint-auth on the header transport', async () => {
    const handler = createCheckpointRouteHandler({ method: 'GET', path: '/h' }, async (ctx: any) =>
      Response.json({ authHeader: ctx.request.headers.get('x-vector-checkpoint-auth') })
    );
    const request = new Request('http://localhost/h', {
      headers: { [CHECKPOINT_AUTH_HEADER]: 'client-value' },
    });

    const json = (await handler(request).then((r) => r.json())) as any;
    expect(json.authHeader).toBeNull();
  });

  it('ctx.request never exposes x-vector-checkpoint-auth on the frame transport', async () => {
    expect.hasAssertions();
    const frame = new TextEncoder().encode('{}');
    const handler = createCheckpointRouteHandler({ method: 'POST', path: '/f', rawRequest: true }, async (ctx: any) => {
      await ctx.request.text();
      return Response.json({ authHeader: ctx.request.headers.get('x-vector-checkpoint-auth') });
    });
    const request = new Request('http://localhost/f', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(frame.byteLength + 2),
        [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
        [CHECKPOINT_AUTH_HEADER]: 'client-value',
      },
      body: frameStream(frame, new TextEncoder().encode('{}'), 1) as any,
      duplex: 'half',
    } as any);

    const json = (await handler(request).then((r) => r.json())) as any;
    expect(json.authHeader).toBeNull();
  });

  it('strips all checkpoint control headers (auth, context, frame, route) on GET and POST', async () => {
    const encoded = Buffer.from(JSON.stringify({ metadata: { from: 'parent' } })).toString('base64url');
    const getHandler = createCheckpointRouteHandler({ method: 'GET', path: '/g' }, async (ctx: any) =>
      Response.json({
        metadata: ctx.metadata,
        auth: ctx.request.headers.get(CHECKPOINT_AUTH_HEADER),
        context: ctx.request.headers.get(CHECKPOINT_CONTEXT_HEADER),
        frame: ctx.request.headers.get(CHECKPOINT_CONTEXT_FRAME_HEADER),
        route: ctx.request.headers.get(CHECKPOINT_ROUTE_HEADER),
      })
    );

    // Header transport GET
    const getRes = (await getHandler(
      new Request('http://localhost/g', {
        method: 'GET',
        headers: {
          [CHECKPOINT_AUTH_HEADER]: 'secret-val',
          [CHECKPOINT_CONTEXT_HEADER]: encoded,
          [CHECKPOINT_ROUTE_HEADER]: 'GET /g',
        },
      })
    ).then((r) => r.json())) as any;
    expect(getRes).toEqual({ metadata: { from: 'parent' }, auth: null, context: null, frame: null, route: null });

    // splitContextFrame with !request.body (GET with frame header present)
    const noBodyFrameRes = (await getHandler(
      new Request('http://localhost/g', {
        method: 'GET',
        headers: {
          [CHECKPOINT_AUTH_HEADER]: 'secret-val',
          [CHECKPOINT_CONTEXT_HEADER]: encoded,
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: '0',
          [CHECKPOINT_ROUTE_HEADER]: 'GET /g',
        },
      })
    ).then((r) => r.json())) as any;
    expect(noBodyFrameRes).toEqual({ metadata: {}, auth: null, context: null, frame: null, route: null });

    // Frame transport POST with all four control headers present
    const frame = new TextEncoder().encode(JSON.stringify({ metadata: { framed: true } }));
    const postHandler = createCheckpointRouteHandler({ method: 'POST', path: '/p' }, async (ctx: any) =>
      Response.json({
        metadata: ctx.metadata,
        content: ctx.content,
        auth: ctx.request.headers.get(CHECKPOINT_AUTH_HEADER),
        context: ctx.request.headers.get(CHECKPOINT_CONTEXT_HEADER),
        frame: ctx.request.headers.get(CHECKPOINT_CONTEXT_FRAME_HEADER),
        route: ctx.request.headers.get(CHECKPOINT_ROUTE_HEADER),
      })
    );
    const postRes = (await postHandler(
      new Request('http://localhost/p', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': String(frame.byteLength + 7),
          [CHECKPOINT_AUTH_HEADER]: 'secret-val',
          [CHECKPOINT_CONTEXT_HEADER]: encoded,
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
          [CHECKPOINT_ROUTE_HEADER]: 'POST /p',
        },
        body: frameStream(frame, new TextEncoder().encode('{"x":1}'), 3) as any,
        duplex: 'half',
      } as any)
    ).then((r) => r.json())) as any;
    expect(postRes).toEqual({
      metadata: { framed: true },
      content: { x: 1 },
      auth: null,
      context: null,
      frame: null,
      route: null,
    });
  });

  it('rejects blank and fractional content-length values in splitContextFrame', async () => {
    const frame = new TextEncoder().encode('{}');
    const body = new TextEncoder().encode('hello');

    for (const invalidLength of ['', '1.5', '1e2', '-5', '7.0', '0x7']) {
      const handler = createCheckpointRouteHandler(
        { method: 'POST', path: '/cl', rawRequest: true },
        async (ctx: any) => {
          const text = await ctx.request.text();
          return Response.json({
            text,
            contentLength: ctx.request.headers.get('content-length'),
          });
        }
      );

      const request = new Request('http://localhost/cl', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'content-length': invalidLength,
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
        },
        body: frameStream(frame, body, 4) as any,
        duplex: 'half',
      } as any);

      const json = (await handler(request).then((r) => r.json())) as any;
      expect(json.text).toBe('hello');
      expect(json.contentLength).toBeNull();
    }
  });
});

describe('checkpoint child JS fallback routing parity (VEC-82)', () => {
  it('separates native routes and matches trailing slashes, greedy params, dot-params, wildcards, and HEAD', async () => {
    const table: Record<string, Record<string, any>> = {};
    registerCheckpointModule(table, {
      user: {
        entry: { method: 'GET', path: '/users/:id' },
        options: { method: 'GET', path: '/users/:id' },
        handler: async (ctx: any) => ({ route: 'user', id: ctx.params.id }),
      },
      greedy: {
        entry: { method: 'GET', path: '/files/:path+' },
        options: { method: 'GET', path: '/files/:path+' },
        handler: async (ctx: any) => ({ route: 'files', path: ctx.params.path }),
      },
      dotParam: {
        entry: { method: 'GET', path: '/items/:id.:ext' },
        options: { method: 'GET', path: '/items/:id.:ext' },
        handler: async (ctx: any) => ({ route: 'item', id: ctx.params.id, ext: ctx.params.ext }),
      },
      wildcard: {
        entry: { method: 'GET', path: '/a/*/b' },
        options: { method: 'GET', path: '/a/*/b' },
        handler: async () => ({ route: 'wild' }),
      },
    });

    const { nativeRoutes, fetch } = createCheckpointRouter(table, null);

    // Only Bun-compatible /users/:id is registered natively; JS-only syntax stays in fetch fallback.
    expect(Object.keys(nativeRoutes)).toEqual(['/users/:id']);

    // Trailing slash on a native route falls back to JS matcher and decodes params.
    const trailingRes = await fetch(new Request('http://localhost/users/a%20b/'));
    expect(trailingRes.status).toBe(200);
    expect(await trailingRes.json()).toEqual({ route: 'user', id: 'a b' });

    // Greedy param (:path+)
    const greedyRes = await fetch(new Request('http://localhost/files/docs/2026/readme.md'));
    expect(greedyRes.status).toBe(200);
    expect(await greedyRes.json()).toEqual({ route: 'files', path: 'docs/2026/readme.md' });

    // Dot-param (:id.:ext)
    const dotRes = await fetch(new Request('http://localhost/items/42.json'));
    expect(dotRes.status).toBe(200);
    expect(await dotRes.json()).toEqual({ route: 'item', id: '42', ext: 'json' });

    // Mid-path wildcard (/a/*/b)
    const wildRes = await fetch(new Request('http://localhost/a/x/y/b'));
    expect(wildRes.status).toBe(200);
    expect(await wildRes.json()).toEqual({ route: 'wild' });

    // HEAD falls back to the GET route (the child's Bun server leaves the body off the wire).
    const headRes = await fetch(new Request('http://localhost/users/123/', { method: 'HEAD' }));
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('content-type')).toBe('application/json');

    // Unknown route returns JSON 404.
    const notFoundRes = await fetch(new Request('http://localhost/nope'));
    expect(notFoundRes.status).toBe(404);
    expect(await notFoundRes.json()).toEqual({ error: true, message: 'Not Found', statusCode: 404 });
  });

  it("calls native handlers with the request only, so Bun's server argument never becomes ctx.params (VEC-88)", async () => {
    const table: Record<string, Record<string, any>> = {};
    registerCheckpointModule(table, {
      staticRoute: {
        entry: { method: 'GET', path: '/static' },
        options: { method: 'GET', path: '/static' },
        handler: async (ctx: any) => ({
          params: ctx.params,
          plain: Object.getPrototypeOf(ctx.params) === Object.prototype,
        }),
      },
    });

    const { nativeRoutes } = createCheckpointRouter(table, null);
    // Bun.serve calls a native route as `(request, server)` and sets `request.params = {}` on static routes.
    const request = Object.assign(new Request('http://localhost/static'), { params: {} });
    const callAsBun = nativeRoutes['/static']!.GET as unknown as (
      request: Request,
      server: unknown
    ) => Promise<Response>;
    const response = await callAsBun(request, { port: 3000, hostname: 'localhost' });

    expect(await response.json()).toEqual({ params: {}, plain: true });
  });

  it('enforces checkpoint secret on JS fallback routes', async () => {
    const table: Record<string, Record<string, any>> = {};
    registerCheckpointModule(table, {
      greedy: {
        entry: { method: 'GET', path: '/files/:path+' },
        options: { method: 'GET', path: '/files/:path+' },
        handler: async (ctx: any) => ({ path: ctx.params.path }),
      },
    });

    const { fetch } = createCheckpointRouter(table, 'secret-token');
    const denied = await fetch(new Request('http://localhost/files/a/b'));
    expect(denied.status).toBe(403);
  });

  it('caches secret SHA-256 digest across requests and parses query without URL allocation (VEC-84)', async () => {
    const secretA = 'a'.repeat(64);
    const secretB = 'b'.repeat(64);
    const reqA = new Request('http://localhost/q', { headers: { [CHECKPOINT_AUTH_HEADER]: secretA } });
    const reqB = new Request('http://localhost/q', { headers: { [CHECKPOINT_AUTH_HEADER]: secretB } });

    expect(isCheckpointRequestAuthorized(reqA, secretA)).toBe(true);
    expect(isCheckpointRequestAuthorized(reqA, secretA)).toBe(true);
    expect(isCheckpointRequestAuthorized(reqB, secretA)).toBe(false);
    // Switching secrets invalidates the single-slot digest cache cleanly.
    expect(isCheckpointRequestAuthorized(reqB, secretB)).toBe(true);
    expect(isCheckpointRequestAuthorized(reqA, secretB)).toBe(false);

    // Query parsing handles no-query, repeated params, encoded values, and fragments.
    const handler = createCheckpointRouteHandler({ method: 'GET', path: '/q' }, async (ctx: any) =>
      Response.json({ query: ctx.query })
    );
    const empty = (await handler(new Request('http://localhost/q')).then((r) => r.json())) as any;
    expect(empty.query).toEqual({});

    const parsed = (await handler(new Request('http://localhost/q?tag=a&tag=b&msg=hello%20world#ignored')).then((r) =>
      r.json()
    )) as any;
    expect(parsed.query).toEqual({ tag: ['a', 'b'], msg: 'hello world' });

    // A '?' inside a URL fragment is NOT a query string (matches new URL(url).searchParams).
    const fragWithQuestion = (await handler(new Request('http://localhost/q#frag?notquery=1')).then((r) =>
      r.json()
    )) as any;
    expect(fragWithQuestion.query).toEqual({});
  });
});

describe('checkpoint child exact-pattern live-route gating (VEC-93)', () => {
  it('dispatches strictly to x-vector-checkpoint-route (including via native route delegation, HEAD, trailing slash, greedy/wildcard, and stale native params)', async () => {
    const table: Record<string, Record<string, any>> = {};
    registerCheckpointModule(table, {
      adminLiteral: route({ method: 'GET', path: '/users/admin' }, () => ({ handler: 'admin-literal' })),
      userParam: route({ method: 'GET', path: '/users/:id' }, (ctx) => ({
        handler: 'user-param',
        id: ctx.params.id,
        routeHeader: ctx.request.headers.get(CHECKPOINT_ROUTE_HEADER),
      })),
      userPosts: route({ method: 'GET', path: '/users/:userId/posts' }, (ctx) => ({
        handler: 'user-posts',
        userId: ctx.params.userId,
      })),
      userWild: route({ method: 'GET', path: '/users/:id/*' }, (ctx) => ({
        handler: 'user-wild',
        params: ctx.params,
      })),
      filesSecret: route({ method: 'GET', path: '/files/secret/key' }, () => ({ handler: 'files-secret' })),
      filesGreedy: route({ method: 'GET', path: '/files/:rest+' }, (ctx) => ({
        handler: 'files-greedy',
        rest: ctx.params.rest,
      })),
      bareWild: route({ method: 'GET', path: '*' }, (ctx) => ({
        handler: 'bare-wild',
        wildcard: ctx.params.wildcard,
      })),
    });

    const { nativeRoutes, fetch } = createCheckpointRouter(table, 'top-secret');
    const authHeaders = { [CHECKPOINT_AUTH_HEADER]: 'top-secret' };

    // 1. Native entry `/users/admin` delegates to `fetch` when header names `GET /users/:id`.
    const delegated = await nativeRoutes['/users/admin']!.GET!(
      new Request('http://localhost/users/admin', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /users/:id' },
      })
    );
    expect(delegated.status).toBe(200);
    expect(await delegated.json()).toEqual({ handler: 'user-param', id: 'admin', routeHeader: null });

    // 2. Native entry runs directly when header matches its own routeKey.
    const directNative = await nativeRoutes['/users/admin']!.GET!(
      new Request('http://localhost/users/admin', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /users/admin' },
      })
    );
    expect(directNative.status).toBe(200);
    expect(await directNative.json()).toEqual({ handler: 'admin-literal' });

    // 3. Stale `request.params` attached by Bun on a delegated native route never leaks to target handler.
    const nativeWithStaleParams = Object.assign(
      new Request('http://localhost/users/42/posts', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /users/:id/*' },
      }),
      { params: { userId: '42' } }
    );
    const wildDelegated = await nativeRoutes['/users/:userId/posts']!.GET!(nativeWithStaleParams);
    expect(wildDelegated.status).toBe(200);
    expect(await wildDelegated.json()).toEqual({
      handler: 'user-wild',
      params: { id: '42', wildcard: 'posts' },
    });

    // 4. Trailing slash & percent-encoded params on exact literal & param targets.
    const trailingLiteral = await fetch(
      new Request('http://localhost/users/admin/', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /users/admin' },
      })
    );
    expect(trailingLiteral.status).toBe(200);
    expect(await trailingLiteral.json()).toEqual({ handler: 'admin-literal' });

    const exactLiteralViaFetch = await fetch(
      new Request('http://localhost/users/admin', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /users/admin' },
      })
    );
    expect(exactLiteralViaFetch.status).toBe(200);
    expect(await exactLiteralViaFetch.json()).toEqual({ handler: 'admin-literal' });

    const encodedParam = await fetch(
      new Request('http://localhost/users/foo%20bar/', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /users/:id' },
      })
    );
    expect(encodedParam.status).toBe(200);
    expect(await encodedParam.json()).toEqual({ handler: 'user-param', id: 'foo bar', routeHeader: null });

    // 5. HEAD with `GET /users/:id` and explicit `HEAD /users/:id` both reach child `GET /users/:id`.
    const headViaGetRoute = await fetch(
      new Request('http://localhost/users/admin', {
        method: 'HEAD',
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /users/:id' },
      })
    );
    expect(headViaGetRoute.status).toBe(200);
    expect(await headViaGetRoute.json()).toEqual({ handler: 'user-param', id: 'admin', routeHeader: null });

    const headViaHeadRoute = await fetch(
      new Request('http://localhost/users/admin', {
        method: 'HEAD',
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'HEAD /users/:id' },
      })
    );
    expect(headViaHeadRoute.status).toBe(200);
    expect(await headViaHeadRoute.json()).toEqual({ handler: 'user-param', id: 'admin', routeHeader: null });

    // 6. Greedy `:rest+` and bare `*` catch-all patterns work cleanly.
    const greedyRes = await fetch(
      new Request('http://localhost/files/secret/key', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET /files/:rest+' },
      })
    );
    expect(greedyRes.status).toBe(200);
    expect(await greedyRes.json()).toEqual({ handler: 'files-greedy', rest: 'secret/key' });

    const bareWildRes = await fetch(
      new Request('http://localhost/anything/else', {
        headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: 'GET *' },
      })
    );
    expect(bareWildRes.status).toBe(200);
    expect(await bareWildRes.json()).toEqual({ handler: 'bare-wild', wildcard: 'anything/else' });
  });

  it('returns 404 with no raw-path fallback for absent, wrong-method, mismatched-URL, prototype-key, or malformed x-vector-checkpoint-route', async () => {
    const table: Record<string, Record<string, any>> = {};
    registerCheckpointModule(table, {
      adminLiteral: route({ method: 'GET', path: '/users/admin' }, () => ({ handler: 'admin-literal' })),
      userParam: route({ method: 'GET', path: '/users/:id' }, (ctx) => ({ handler: 'user-param', id: ctx.params.id })),
    });

    const { fetch } = createCheckpointRouter(table, 'top-secret');
    const authHeaders = { [CHECKPOINT_AUTH_HEADER]: 'top-secret' };

    const cases: Array<{ url: string; method?: string; routeHeader: string }> = [
      // Absent pattern in checkpoint (even though `/users/admin` exists literally)
      { url: 'http://localhost/users/admin', routeHeader: 'GET /users/:userId' },
      { url: 'http://localhost/users/admin', routeHeader: 'GET /*' },
      // Wrong method on an existing pattern
      { url: 'http://localhost/users/admin', method: 'POST', routeHeader: 'POST /users/:id' },
      // URL pathname does not match the target pattern's regex
      { url: 'http://localhost/other/path', routeHeader: 'GET /users/:id' },
      // Prototype keys and malformed values
      { url: 'http://localhost/users/admin', routeHeader: 'GET __proto__' },
      { url: 'http://localhost/users/admin', routeHeader: 'GET toString' },
      { url: 'http://localhost/users/admin', routeHeader: 'constructor /users/admin' },
      { url: 'http://localhost/users/admin', routeHeader: '' },
      { url: 'http://localhost/users/admin', routeHeader: 'GET' },
      { url: 'http://localhost/users/admin', routeHeader: 'GET ' },
      { url: 'http://localhost/users/admin', routeHeader: ' /users/admin' },
      { url: 'http://localhost/users/admin', routeHeader: 'GET\t /users/admin' },
    ];

    for (const c of cases) {
      const res = await fetch(
        new Request(c.url, {
          method: c.method ?? 'GET',
          headers: { ...authHeaders, [CHECKPOINT_ROUTE_HEADER]: c.routeHeader },
        })
      );
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: true, message: 'Not Found', statusCode: 404 });
    }

    // Auth is still checked before route dispatch when x-vector-checkpoint-route is set.
    const unauth = await fetch(
      new Request('http://localhost/users/admin', {
        headers: { [CHECKPOINT_ROUTE_HEADER]: 'GET /users/:id' },
      })
    );
    expect(unauth.status).toBe(403);
  });
});

describe('checkpoint child route bodyLimit (VEC-123)', () => {
  const uploadModule = (bodyLimit: unknown) => ({
    upload: route({ method: 'POST', path: '/upload', bodyLimit: bodyLimit as number }, (ctx) => ({
      bytes: String(ctx.content ?? '').length,
    })),
  });

  // The child registered routes without the live router's check, so an invalid limit meant no limit
  // at all there (an 8-byte body got 200). It now fails to boot with the same ConfigurationError.
  // @behaviour LIMIT-008
  it.each([
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    '8',
  ])('registerCheckpointModule rejects bodyLimit %p with a ConfigurationError naming the route', (bodyLimit) => {
    const register = () => registerCheckpointModule({}, uploadModule(bodyLimit));
    expect(register).toThrow(ConfigurationError);
    expect(register).toThrow(`Invalid bodyLimit for route POST /upload: ${String(bodyLimit)}`);
  });

  // @behaviour LIMIT-008
  it('rejects an invalid bodyLimit on a route group member too', () => {
    const group = routeGroup([route({ method: 'put', path: '/g', bodyLimit: -1 }, () => ({ ok: true }))]);
    expect(() => registerCheckpointModule({}, { group })).toThrow(ConfigurationError);
    expect(() => registerCheckpointModule({}, { group })).toThrow('Invalid bodyLimit for route PUT /g: -1');
  });

  // @behaviour LIMIT-007 LIMIT-008
  it('enforces bodyLimit on rawRequest: true routes for content-length and chunked streams', async () => {
    const handler = createCheckpointRouteHandler(
      { method: 'POST', path: '/raw-upload', rawRequest: true, bodyLimit: 16 },
      async (ctx: any) => {
        const text = await ctx.request.text();
        return { bytes: text.length, text };
      }
    );

    // Within limit (framed request): succeeds with 200.
    const frame = new TextEncoder().encode(JSON.stringify({ metadata: { ok: true } }));
    const okBody = new TextEncoder().encode('0123456789abcdef'); // 16 bytes
    const okRes = await handler(
      new Request('http://localhost/raw-upload', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'content-length': String(frame.byteLength + okBody.byteLength),
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
        },
        body: frameStream(frame, okBody, 4) as any,
        duplex: 'half',
      } as any)
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ bytes: 16, text: '0123456789abcdef' });

    // Content-Length > bodyLimit (after subtracting frame length): rejects with 413 upfront.
    let handlerRan = false;
    const guardedHandler = createCheckpointRouteHandler(
      { method: 'POST', path: '/raw-upload', rawRequest: true, bodyLimit: 16 },
      async (ctx: any) => {
        handlerRan = true;
        return { text: await ctx.request.text() };
      }
    );
    const overBody = new TextEncoder().encode('x'.repeat(17));
    const clRes = await guardedHandler(
      new Request('http://localhost/raw-upload', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          'content-length': String(frame.byteLength + overBody.byteLength),
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
        },
        body: frameStream(frame, overBody, 4) as any,
        duplex: 'half',
      } as any)
    );
    expect(clRes.status).toBe(413);
    expect(handlerRan).toBe(false);

    // Chunked stream (no content-length) > bodyLimit: bounded request errors stream with 413.
    const chunkedRes = await handler(
      new Request('http://localhost/raw-upload', {
        method: 'POST',
        headers: {
          'content-type': 'text/plain',
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
        },
        body: frameStream(frame, overBody, 4) as any,
        duplex: 'half',
      } as any)
    );
    expect(chunkedRes.status).toBe(413);
  });

  // @behaviour LIMIT-007 LIMIT-008
  it('bounds unread binary bodies (application/octet-stream) on non-rawRequest routes with bodyLimit', async () => {
    const handler = createCheckpointRouteHandler(
      { method: 'POST', path: '/binary-upload', rawRequest: false, bodyLimit: 16 },
      async (ctx: any) => {
        const bytes = new Uint8Array(await ctx.request.arrayBuffer());
        return { bytes: bytes.byteLength, content: ctx.content ?? null };
      }
    );

    const frame = new TextEncoder().encode(JSON.stringify({ metadata: { bin: true } }));

    // Within limit (16 bytes chunked octet-stream): succeeds with 200.
    const okBinary = new Uint8Array(16).fill(0xab);
    const okRes = await handler(
      new Request('http://localhost/binary-upload', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
        },
        body: frameStream(frame, okBinary, 4) as any,
        duplex: 'half',
      } as any)
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ bytes: 16, content: null });

    // Over limit (17 bytes chunked octet-stream, no Content-Length): bounded stream rejects with 413.
    const overBinary = new Uint8Array(17).fill(0xcd);
    const overRes = await handler(
      new Request('http://localhost/binary-upload', {
        method: 'POST',
        headers: {
          'content-type': 'application/octet-stream',
          [CHECKPOINT_CONTEXT_FRAME_HEADER]: String(frame.byteLength),
        },
        body: frameStream(frame, overBinary, 4) as any,
        duplex: 'half',
      } as any)
    );
    expect(overRes.status).toBe(413);
  });

  // @behaviour LIMIT-007 LIMIT-008
  it('control: bodyLimit 0 registers and accepts only an empty body', async () => {
    const table: Record<string, Record<string, any>> = {};
    registerCheckpointModule(table, uploadModule(0));
    const { fetch } = createCheckpointRouter(table, null);
    const post = (body: string) =>
      fetch(
        new Request('http://localhost/upload', { method: 'POST', headers: { 'content-type': 'text/plain' }, body })
      );

    const empty = await post('');
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ bytes: 0 });
    expect((await post('8 bytes!')).status).toBe(413);
  });

  it('resolveCheckpointAsset joins VECTOR_CHECKPOINT_ASSETS_DIR when set and falls back otherwise', () => {
    const prev = process.env.VECTOR_CHECKPOINT_ASSETS_DIR;
    try {
      delete process.env.VECTOR_CHECKPOINT_ASSETS_DIR;
      expect(resolveCheckpointAsset('data/config.json')).toBe('data/config.json');

      process.env.VECTOR_CHECKPOINT_ASSETS_DIR = '/tmp/ckpt-assets';
      expect(resolveCheckpointAsset('./data/config.json')).toBe('/tmp/ckpt-assets/data/config.json');
    } finally {
      if (prev === undefined) delete process.env.VECTOR_CHECKPOINT_ASSETS_DIR;
      else process.env.VECTOR_CHECKPOINT_ASSETS_DIR = prev;
    }
  });

  it('parses VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE with frame headroom and defaults to 128 MiB + headroom when unset/invalid (CKPT-6)', () => {
    const defaultWithHeadroom = 128 * 1024 * 1024 + 1024 * 1024;
    expect(parseCheckpointMaxRequestBodySizeEnv(undefined)).toBe(defaultWithHeadroom);
    expect(parseCheckpointMaxRequestBodySizeEnv('')).toBe(defaultWithHeadroom);
    expect(parseCheckpointMaxRequestBodySizeEnv('0')).toBe(defaultWithHeadroom);
    expect(parseCheckpointMaxRequestBodySizeEnv('-5')).toBe(defaultWithHeadroom);
    expect(parseCheckpointMaxRequestBodySizeEnv('not-a-number')).toBe(defaultWithHeadroom);
    expect(parseCheckpointMaxRequestBodySizeEnv('Infinity')).toBe(defaultWithHeadroom);

    const target = 135 * 1024 * 1024;
    expect(parseCheckpointMaxRequestBodySizeEnv(String(target))).toBe(target + 1024 * 1024);

    const prev = process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE;
    try {
      delete process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE;
      expect(readCheckpointMaxRequestBodySize()).toBe(defaultWithHeadroom);

      process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE = String(target);
      expect(readCheckpointMaxRequestBodySize()).toBe(target + 1024 * 1024);
    } finally {
      if (prev === undefined) delete process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE;
      else process.env.VECTOR_CHECKPOINT_MAX_REQUEST_BODY_SIZE = prev;
    }
  });
});

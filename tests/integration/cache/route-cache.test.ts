// Route caching through a real server (docs/routing.md "Caching", docs/configuration.md `cache`):
// what is stored and replayed, what never is, coalescing of concurrent misses, and what a custom
// `cache` handler is given. Every "cached" assertion counts handler runs, so a test can only pass
// when the cache really answered (or really did not).
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createRedisCache } from '../../../src/cache/redis'; // vector-framework/cache/redis
import {
  APIError,
  type CachedResponseEnvelope,
  type CacheHandler,
  type CacheOptions,
  createResponse,
  route,
  UncacheableResult,
} from '../../../src/index';
import { fakeRedis, type RouterVariant, routerMatrix, servedBy, startApp } from '../../harness';
import { expectElapsedAtLeast } from '../../helpers/timing';
import { waitFor } from '../../helpers/wait';

/** A GET route at `path` whose handler runs are counted in `runs.count`. */
function countedRoute(path: string, cache: CacheOptions | number | null, respond: (n: number) => unknown) {
  const runs = { count: 0 };
  const definition = route({ method: 'GET', path, expose: true, cache }, () => {
    runs.count += 1;
    return respond(runs.count);
  });
  return { runs, definition };
}

/**
 * A gate for coalescing tests: `before` middleware counts requests that reached the pipeline, and
 * `released` settles once `expected` of them have, plus one macrotask turn. Without I/O between
 * `before` and the cache lookup (GET, no body), every request has joined the in-flight entry by then.
 */
function arrivalGate(expected: number) {
  let arrived = 0;
  let open!: () => void;
  const allArrived = new Promise<void>((resolve) => (open = resolve));
  return {
    before: () => {
      arrived += 1;
      if (arrived === expected) open();
    },
    released: () => allArrived.then(() => new Promise<void>((resolve) => setImmediate(resolve))),
  };
}

/** A custom `cache` handler that records every call and always runs the factory. */
function recordingHandler() {
  const calls: { key: string; ttl: number }[] = [];
  const handler: CacheHandler = async (key, factory, ttl) => {
    calls.push({ key, ttl });
    return factory();
  };
  return { calls, handler };
}

async function bodyBytes(response: Response): Promise<number[]> {
  return [...new Uint8Array(await response.arrayBuffer())];
}

describe('cache option forms', () => {
  // @behaviour CACHE-001 CACHE-002 CACHE-021
  test('cache: { ttl: 60 } caches exactly like cache: 60, and both hand the handler a ttl of 60', async () => {
    const short = countedRoute('/short', 60, (n) => ({ n }));
    const long = countedRoute('/long', { ttl: 60 }, (n) => ({ n }));
    await using app = await startApp({ routes: [short.definition, long.definition] });

    for (const path of ['/short', '/long', '/short', '/long']) {
      expect(await (await app.fetch(path)).json()).toEqual({ n: 1 });
    }
    expect([short.runs.count, long.runs.count]).toEqual([1, 1]);

    const recorder = recordingHandler();
    await using custom = await startApp({
      routes: [
        countedRoute('/short', 60, () => 'x').definition,
        countedRoute('/long', { ttl: 60 }, () => 'x').definition,
      ],
      config: { cache: recorder.handler },
    });
    await custom.fetch('/short');
    await custom.fetch('/long');
    expect(recorder.calls.map((call) => call.ttl)).toEqual([60, 60]);
  });

  // @behaviour CACHE-003
  test('cache: null runs the handler on every request', async () => {
    const uncached = countedRoute('/live', null, (n) => ({ n }));
    await using app = await startApp({ routes: [uncached.definition] });

    for (const n of [1, 2, 3]) {
      expect(await (await app.fetch('/live')).json()).toEqual({ n });
    }
    expect(uncached.runs.count).toBe(3);
  });

  // @behaviour CACHE-004 CACHE-001
  test('an entry is served until its TTL elapses, then the next request runs the handler again', async () => {
    const shortLived = countedRoute('/ttl', 1, (n) => ({ n }));
    await using app = await startApp({ routes: [shortLived.definition] });

    const filledAt = performance.now();
    expect(await (await app.fetch('/ttl')).json()).toEqual({ n: 1 });
    expect(await (await app.fetch('/ttl')).json()).toEqual({ n: 1 });

    await waitFor(async () => ((await (await app.fetch('/ttl')).json()) as { n: number }).n === 2, {
      timeoutMs: 5000,
      intervalMs: 50,
    });
    // A 1 s TTL never expires much before 1 s (a TTL read as milliseconds would expire on the first poll).
    expectElapsedAtLeast(performance.now() - filledAt, 900);
  });

  // @behaviour CACHE-005
  test('cache on a non-GET route without a function key is ignored, with one warning per route at registration', async () => {
    const runs = { post: 0, patch: 0 };
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/submit', expose: true, cache: 60 }, () => ({ post: ++runs.post })),
        route({ method: 'PATCH', path: '/submit', expose: true, cache: { ttl: 60, key: 'k' } }, () => ({
          patch: ++runs.patch,
        })),
      ],
    });

    for (const n of [1, 2, 3]) {
      expect(await (await app.fetch('/submit', { method: 'POST' })).json()).toEqual({ post: n });
      expect(await (await app.fetch('/submit', { method: 'PATCH' })).json()).toEqual({ patch: n });
    }
    const ignored = app.logs.filter((entry) => entry.level === 'warn' && entry.text.includes('cache ignored for'));
    expect(ignored.map((entry) => entry.text.match(/\[vector\] cache ignored for (\w+ \/\w+)/)?.[1]).sort()).toEqual([
      'PATCH /submit',
      'POST /submit',
    ]);
  });
});

describe('what a cache hit returns', () => {
  for (const variant of routerMatrix('/made')) {
    // @behaviour CACHE-007
    test(`${variant.name}: a hit reproduces the stored status, status text, headers and body`, async () => {
      let runs = 0;
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, (ctx) => {
            runs += 1;
            return createResponse(
              201,
              { made: 'widget' },
              { statusText: 'Made It', headers: { 'x-a': '1', 'x-served-by': servedBy(ctx.request) } }
            );
          }),
        ],
      });

      const snapshot = async () => {
        const response = await app.fetch(variant.path('7'), { method: variant.method });
        return {
          status: response.status,
          statusText: response.statusText,
          contentType: response.headers.get('content-type'),
          xA: response.headers.get('x-a'),
          servedBy: response.headers.get('x-served-by'),
          body: await response.text(),
        };
      };
      const miss = await snapshot();
      const hit = await snapshot();

      expect(miss).toEqual({
        status: 201,
        // Bun's server sends the standard reason phrase, cached or not; the custom one is kept in the
        // envelope (see the custom-handler round trip below).
        statusText: expect.any(String),
        contentType: 'application/json',
        xA: '1',
        servedBy: variant.router,
        body: variant.method === 'HEAD' ? '' : '{"made":"widget"}',
      });
      expect(hit).toEqual(miss);
      expect(runs).toBe(1);
    });
  }

  // @behaviour CACHE-006
  test('every hit is a new Response: headers an after middleware appends never pile up', async () => {
    const cached = countedRoute('/fresh', 60, () => ({ ok: true }));
    await using app = await startApp({
      routes: [cached.definition],
      config: {
        after: [
          (response) => {
            response.headers.append('x-after', 'once');
            return response;
          },
        ],
      },
    });

    for (let i = 0; i < 3; i += 1) {
      expect((await app.fetch('/fresh')).headers.get('x-after')).toBe('once');
    }
    expect(cached.runs.count).toBe(1);
  });

  const text = (value: string) => new TextEncoder().encode(value);
  const json = text('{"compressed":true}');
  const bodies: { name: string; headers: Record<string, string>; sent: Uint8Array; received?: Uint8Array }[] = [
    {
      name: 'application/octet-stream, every byte value',
      headers: { 'content-type': 'application/octet-stream' },
      sent: Uint8Array.from({ length: 256 }, (_, i) => i),
    },
    { name: 'no content type, bytes that are not UTF-8', headers: {}, sent: Uint8Array.from([0xff, 0xfe, 0x00, 0x80]) },
    {
      name: 'ISO-8859-1 text',
      headers: { 'content-type': 'text/plain; charset=iso-8859-1' },
      sent: Uint8Array.from([0x63, 0x61, 0x66, 0xe9]), // "café"
    },
    {
      name: 'UTF-8 text with a quoted charset after another parameter',
      headers: { 'content-type': 'text/plain; format=flowed; charset="UTF-8"' },
      sent: text('naïve ✓'),
    },
    { name: 'text with a valueless parameter', headers: { 'content-type': 'text/plain; foo' }, sent: text('plain') },
    {
      // fetch decompresses, so the client sees the JSON; a body mangled in the cache would not inflate.
      name: 'gzip-encoded JSON',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      sent: Bun.gzipSync(json),
      received: json,
    },
  ];
  for (const body of bodies) {
    // @behaviour CACHE-008 CACHE-007
    test(`a body survives the cache byte for byte: ${body.name}`, async () => {
      const cached = countedRoute('/blob', 60, () => new Response(body.sent, { headers: body.headers }));
      await using app = await startApp({ routes: [cached.definition] });

      const contentTypes: (string | null)[] = [];
      for (let i = 0; i < 2; i += 1) {
        const response = await app.fetch('/blob');
        contentTypes.push(response.headers.get('content-type'));
        expect(await bodyBytes(response)).toEqual([...(body.received ?? body.sent)]);
      }
      expect(contentTypes[1]).toBe(contentTypes[0]);
      expect(cached.runs.count).toBe(1);
    });
  }

  // @behaviour CACHE-007
  test('a 204 is cached and replayed without a body', async () => {
    const empty = countedRoute('/empty', 60, () => new Response(null, { status: 204, headers: { 'x-done': '1' } }));
    await using app = await startApp({ routes: [empty.definition] });

    for (let i = 0; i < 2; i += 1) {
      const response = await app.fetch('/empty');
      expect(response.status).toBe(204);
      expect(response.headers.get('x-done')).toBe('1');
      expect(await response.text()).toBe('');
    }
    expect(empty.runs.count).toBe(1);
  });

  // @behaviour CACHE-036
  test('a cached route buffers a streamed body before sending it; an uncached one streams it', async () => {
    const encoder = new TextEncoder();
    function gatedStream() {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let markFirstQueued!: () => void;
      const firstQueued = new Promise<void>((resolve) => (markFirstQueued = resolve));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('first;'));
          markFirstQueued();
          void released.then(() => {
            controller.enqueue(encoder.encode('second'));
            controller.close();
          });
        },
      });
      return { body, release, firstQueued };
    }
    let current = gatedStream();
    let bufferedRuns = 0;
    const respond = () => new Response(current.body, { headers: { 'content-type': 'text/plain' } });
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/live', expose: true }, respond),
        route({ method: 'GET', path: '/buffered', expose: true, cache: 60 }, () => {
          bufferedRuns += 1;
          return respond();
        }),
        route({ method: 'GET', path: '/ping', expose: true }, () => 'pong'),
      ],
    });

    // Control: without cache, the first chunk reaches the client while the stream is still open.
    const live = await app.fetch('/live');
    const reader = live.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('first;');
    current.release();
    await reader.cancel();

    current = gatedStream();
    let headersArrived = false;
    const buffered = app.fetch('/buffered').then((response) => {
      headersArrived = true;
      return response;
    });
    await current.firstQueued;
    await (await app.fetch('/ping')).text(); // a full round trip while the stream is still open
    expect(headersArrived).toBe(false);

    current.release();
    expect(await (await buffered).text()).toBe('first;second');
    expect(await (await app.fetch('/buffered')).text()).toBe('first;second'); // and it was stored whole
    expect(bufferedRuns).toBe(1);
  });
});

describe('responses that are never stored', () => {
  const uncacheable: { name: string; respond: () => Response; status: number }[] = [
    {
      name: '301 redirect',
      status: 301,
      respond: () => new Response(null, { status: 301, headers: { location: '/x' } }),
    },
    {
      name: '302 redirect',
      status: 302,
      respond: () => new Response(null, { status: 302, headers: { location: '/x' } }),
    },
    { name: '404', status: 404, respond: () => createResponse(404, { missing: true }) },
    { name: '418', status: 418, respond: () => createResponse(418, { teapot: true }) },
    { name: '500', status: 500, respond: () => createResponse(500, { broken: true }) },
    { name: '503', status: 503, respond: () => createResponse(503, { down: true }) },
  ];
  for (const variant of routerMatrix('/status')) {
    // @behaviour CACHE-009 CACHE-014
    test(`${variant.name}: non-2xx responses re-run the handler on every request`, async () => {
      const runs = new Map<string, number>();
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, (ctx) => {
            const which = uncacheable.find((c) => c.name === ctx.request.headers.get('x-case'))!;
            runs.set(which.name, (runs.get(which.name) ?? 0) + 1);
            return which.respond();
          }),
        ],
      });

      for (const which of uncacheable) {
        for (let i = 0; i < 2; i += 1) {
          const response = await app.fetch(variant.path('1'), {
            method: variant.method,
            headers: { 'x-case': which.name },
            redirect: 'manual',
          });
          expect(response.status).toBe(which.status);
        }
        expect(runs.get(which.name)).toBe(2);
      }
    });
  }

  // @behaviour CACHE-011
  test('a response that sets a cookie is never stored: every client gets its own cookie', async () => {
    const withCookie = countedRoute('/session', 60, (n) =>
      createResponse(200, { n }, { cookies: [{ name: 'sid', value: `s${n}`, path: '/' }] })
    );
    await using app = await startApp({ routes: [withCookie.definition] });

    const cookies = [];
    for (let i = 0; i < 3; i += 1) {
      const response = await app.fetch('/session');
      cookies.push(response.headers.getSetCookie());
    }
    expect(cookies).toEqual([['sid=s1; Path=/'], ['sid=s2; Path=/'], ['sid=s3; Path=/']]);
    expect(withCookie.runs.count).toBe(3);
  });

  for (const [cacheControl, stored] of [
    ['no-store', false],
    ['private', false],
    ['private, max-age=60', false],
    ['no-cache, no-store', false],
    ['public, max-age=60', true],
    ['no-cache', true],
  ] as const) {
    // @behaviour CACHE-012
    test(`cache-control: ${cacheControl} is ${stored ? 'stored' : 'never stored'}`, async () => {
      const controlled = countedRoute('/cc', 60, (n) =>
        createResponse(200, { n }, { headers: { 'cache-control': cacheControl } })
      );
      await using app = await startApp({ routes: [controlled.definition] });

      await app.fetch('/cc');
      const second = await app.fetch('/cc');
      expect(second.headers.get('cache-control')).toBe(cacheControl);
      expect(await second.json()).toEqual({ n: stored ? 1 : 2 });
    });
  }
});

describe('validation and body parsing run before the cache lookup', () => {
  const pageSchema = z.object({ query: z.object({ page: z.string().regex(/^\d+$/) }) });
  const listApp = () => {
    let runs = 0;
    const definition = route(
      { method: 'GET', path: '/list', expose: true, cache: { ttl: 60, key: 'list' }, schema: { input: pageSchema } },
      (ctx) => {
        runs += 1;
        return { page: ctx.query.page, run: runs };
      }
    );
    return { definition, runs: () => runs };
  };

  // @behaviour CACHE-010
  test('a 422 is never stored: the next valid request for the same key runs the handler', async () => {
    const list = listApp();
    await using app = await startApp({ routes: [list.definition] });

    expect((await app.fetch('/list?page=abc')).status).toBe(422);
    const valid = await app.fetch('/list?page=1');
    expect(valid.status).toBe(200);
    expect(await valid.json()).toEqual({ page: '1', run: 1 });
  });

  // @behaviour CACHE-029 CACHE-024
  test('an invalid request gets its 422 even when an entry exists for its key', async () => {
    const list = listApp();
    await using app = await startApp({ routes: [list.definition] });

    expect(await (await app.fetch('/list?page=1')).json()).toEqual({ page: '1', run: 1 });
    const invalid = await app.fetch('/list?page=abc');
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({ statusCode: 422, message: 'Validation failed' });
    // The entry is still there: the string key ignores the query, so page=2 is a hit.
    expect(await (await app.fetch('/list?page=2')).json()).toEqual({ page: '1', run: 1 });
    expect(list.runs()).toBe(1);
  });

  // @behaviour CACHE-029 CACHE-028
  test('a malformed JSON body gets its 400 even when an entry exists for its function key', async () => {
    let runs = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'POST', path: '/search', expose: true, cache: { ttl: 60, key: () => 'same' } }, () => ({
          run: ++runs,
        })),
      ],
    });
    const post = (body: string) =>
      app.fetch('/search', { method: 'POST', headers: { 'content-type': 'application/json' }, body });

    expect(await (await post('{"q":"a"}')).json()).toEqual({ run: 1 });
    const malformed = await post('{"q":');
    expect(malformed.status).toBe(400);
    expect(await malformed.json()).toMatchObject({ statusCode: 400, message: 'Malformed JSON body' });
    expect(await (await post('{"q":"b"}')).json()).toEqual({ run: 1 });
  });
});

/** Requests sent at once to coalesce on one cache key. */
const CONCURRENT = 5;

describe('concurrent requests for one key', () => {
  // @behaviour CACHE-015
  test('concurrent cold requests run the handler once and all receive its result', async () => {
    const gate = arrivalGate(CONCURRENT);
    let runs = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/cold', expose: true, cache: 60 }, async () => {
          runs += 1;
          await gate.released();
          return { run: runs };
        }),
      ],
      config: { before: [gate.before] },
    });

    const bodies = await Promise.all(Array.from({ length: CONCURRENT }, async () => (await app.fetch('/cold')).json()));
    expect(bodies).toEqual(Array.from({ length: CONCURRENT }, () => ({ run: 1 })));
    expect(runs).toBe(1);
  });

  // Control for the coalesced throws below: one request, no waiters, gets the thrown response itself.
  // @behaviour CACHE-013 ERR-002
  test('a cached route whose handler throws an APIError answers with it and stores nothing', async () => {
    let runs = 0;
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/fails', expose: true, cache: 60 }, () => {
          runs += 1;
          throw APIError.conflict('version clash');
        }),
      ],
    });

    for (const run of [1, 2]) {
      const response = await app.fetch('/fails');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: true, statusCode: 409, message: 'version clash' });
      expect(runs).toBe(run);
    }
  });

  // @behaviour CACHE-016 CACHE-011
  test('a coalesced result that turns out uncacheable is re-run for each waiter, never shared', async () => {
    const gate = arrivalGate(3);
    let runs = 0;
    await using app = await startApp({
      routes: [
        // Request headers are not part of the key, so all three requests coalesce on one entry.
        route({ method: 'GET', path: '/greet', expose: true, cache: 60 }, async (ctx) => {
          runs += 1;
          await gate.released();
          const who = ctx.request.headers.get('x-who')!;
          return createResponse(200, { who }, { headers: { 'x-who': who }, cookies: [{ name: 'who', value: who }] });
        }),
      ],
      config: { before: [gate.before] },
    });

    const whos = ['ann', 'ben', 'cat'];
    const responses = await Promise.all(whos.map((who) => app.fetch('/greet', { headers: { 'x-who': who } })));
    for (const [i, response] of responses.entries()) {
      expect(await response.json()).toEqual({ who: whos[i] });
      expect(response.headers.getSetCookie()).toEqual([`who=${whos[i]}`]);
    }
    expect(runs).toBe(3);
  });
});

/**
 * A custom `cache` handler written as docs/routing.md asks: it stores each envelope as JSON, lets
 * factory errors propagate, and coalesces concurrent misses for a key into one `factory()` call.
 */
function coalescingJsonCache(): CacheHandler {
  const stored = new Map<string, string>();
  const inflight = new Map<string, Promise<unknown>>();
  return async (key, factory) => {
    const hit = stored.get(key);
    if (hit !== undefined) return JSON.parse(hit);
    let pending = inflight.get(key);
    if (!pending) {
      pending = factory()
        .then((envelope) => {
          stored.set(key, JSON.stringify(envelope));
          return envelope;
        })
        .finally(() => inflight.delete(key));
      inflight.set(key, pending);
    }
    return pending;
  };
}

interface CacheBackend {
  name: string;
  /** The app's `cache` config (none for the built-in memory cache), closed by `await using`. */
  start(): { cache?: CacheHandler } & AsyncDisposable;
}

/** Every way an app can cache a route. Each coalesces concurrent misses for one key. */
const cacheBackends: CacheBackend[] = [
  { name: 'memory cache', start: () => ({ [Symbol.asyncDispose]: async () => {} }) },
  {
    name: 'Redis adapter on a fake Redis',
    start() {
      const redis = fakeRedis();
      const cache = createRedisCache({ url: `redis://${redis.address}` });
      return {
        cache,
        [Symbol.asyncDispose]: async () => {
          await cache.close();
          await redis.stop();
        },
      };
    },
  },
  // CI's live-Redis job sets REDIS_URL.
  ...(process.env.REDIS_URL
    ? [
        {
          name: 'Redis adapter on a live Redis',
          start() {
            // A fresh namespace, so tests sharing the live Redis never see each other's entries.
            const keyPrefix = `vec137:${crypto.randomUUID()}:`;
            const cache = createRedisCache({ url: process.env.REDIS_URL, keyPrefix });
            return { cache, [Symbol.asyncDispose]: () => cache.close() };
          },
        },
      ]
    : []),
  { name: 'custom handler', start: () => ({ cache: coalescingJsonCache(), [Symbol.asyncDispose]: async () => {} }) },
];

/** docs/routing.md: Vector reads at most 64 KiB of a thrown body to copy it for every waiter. */
const COPIED_BODY_LIMIT = 64 * 1024;
const CHUNK = 16 * 1024;

/** `length` bytes of `a`..`z` repeating, as if cut from offset `from` of one endless run of them. */
function letters(from: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = 97 + ((from + i) % 26);
  return bytes;
}

/** `letters(0, size)` streamed in 16 KiB chunks. */
function streamedLetters(size: number): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream({
    pull(controller) {
      if (sent === size) return controller.close();
      const length = Math.min(CHUNK, size - sent);
      controller.enqueue(letters(sent, length));
      sent += length;
    },
  });
}

/** What a client saw of a response: status, headers (`date` left out) and body, one character per byte. */
async function seen(response: Response) {
  return {
    status: response.status,
    headers: [...response.headers].filter(([name]) => name !== 'date'),
    body: Buffer.from(await response.arrayBuffer()).toString('latin1'),
  };
}

/** The first `length` bytes of a response body; the rest is cancelled. */
async function firstBytes(response: Response, length: number): Promise<Uint8Array> {
  const reader = response.body!.getReader();
  const received = new Uint8Array(length);
  let filled = 0;
  while (filled < length) {
    const { done, value } = await reader.read();
    if (done) break;
    received.set(value.subarray(0, length - filled), filled);
    filled += Math.min(value.byteLength, length - filled);
  }
  await reader.cancel();
  return received.subarray(0, filled);
}

/**
 * Sends `requests` (request headers are not part of the key) that coalesce on one key of a cached
 * route whose handler throws `thrown(request)` once all of them have arrived, then one more request
 * on its own. Returns what each client saw, and the handler runs each round took.
 */
async function throwWhileCoalesced(
  backend: CacheBackend,
  variant: RouterVariant,
  thrown: (request: Request) => unknown,
  requests: RequestInit[] = Array.from({ length: CONCURRENT }, () => ({ method: variant.method }))
) {
  await using cache = backend.start();
  const gate = arrivalGate(requests.length);
  let runs = 0;
  let runsWhileParked = 0;
  await using app = await startApp({
    routes: [
      route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, async (ctx) => {
        const run = ++runs;
        await gate.released();
        if (run === 1) runsWhileParked = runs;
        throw thrown(ctx.request);
      }),
    ],
    config: { before: [gate.before], cache: cache.cache },
  });

  const send = async (init: RequestInit) => seen(await app.fetch(variant.path('1'), init));
  const coalesced = await Promise.all(requests.map(send));
  // They coalesced: until the first run threw, every request waited on it and no other run started.
  expect(runsWhileParked).toBe(1);
  const coalescedRuns = runs;
  const alone = await send({ method: variant.method });
  return { coalesced, alone, runs: [coalescedRuns, runs - coalescedRuns] };
}

describe.each(cacheBackends)('a cached handler that throws while requests are coalesced, $name', (backend) => {
  for (const variant of routerMatrix('/fails')) {
    const isHead = variant.method === 'HEAD';

    // @behaviour CACHE-013
    test(`${variant.name}: a thrown Error gives every waiter the 500 error body, and nothing is stored`, async () => {
      const { coalesced, alone, runs } = await throwWhileCoalesced(backend, variant, () => new Error('database down'));

      expect(runs).toEqual([1, 1]); // the waiters shared the one failed run, and nothing was stored
      for (const response of [...coalesced, alone]) {
        expect(response.status).toBe(500);
        if (!isHead) {
          expect(JSON.parse(response.body)).toMatchObject({
            error: true,
            statusCode: 500,
            message: 'Internal Server Error',
          });
        }
      }
    });

    // VEC-137: the waiters were handed the one thrown Response; all but one answered with a plain-text 500.
    // @behaviour CACHE-013 ERR-002
    test(`${variant.name}: a thrown APIError gives every waiter the same 409, and nothing is stored (VEC-137)`, async () => {
      const { coalesced, alone, runs } = await throwWhileCoalesced(backend, variant, () =>
        APIError.conflict('version clash')
      );

      expect(runs).toEqual([1, 1]);
      for (const response of [...coalesced, alone]) {
        expect(response.status).toBe(409);
        if (!isHead) {
          expect(JSON.parse(response.body)).toMatchObject({ error: true, statusCode: 409, message: 'version clash' });
        }
      }
      // From one run: the same headers and body, down to the timestamp.
      for (const response of coalesced) expect(response).toEqual(coalesced[0]!);
    });

    // @behaviour CACHE-013 ERR-002
    test(`${variant.name}: every waiter gets each repeated header of a thrown Response`, async () => {
      const { coalesced, alone, runs } = await throwWhileCoalesced(backend, variant, () => {
        const headers = new Headers({ 'content-type': 'text/plain;charset=utf-8' });
        headers.append('x-reason', 'locked');
        headers.append('x-reason', 'again');
        return new Response('try again later', { status: 423, headers });
      });

      expect(runs).toEqual([1, 1]);
      for (const response of [...coalesced, alone]) {
        expect(response).toEqual({
          status: 423,
          headers: expect.arrayContaining([
            ['content-type', 'text/plain;charset=utf-8'],
            ['content-length', '15'],
            ['x-reason', 'locked, again'],
          ]),
          body: isHead ? '' : 'try again later',
        });
      }
      for (const response of coalesced) expect(response).toEqual(coalesced[0]!);
    });

    // Headers that keep a returned response out of the cache keep a thrown one from being copied.
    const perClient: { name: string; headers: (who: string) => [string, string][] }[] = [
      {
        name: 'sets cookies',
        headers: (who) => [
          ['set-cookie', `session=${who}`],
          ['set-cookie', `csrf=${who}-token`],
        ],
      },
      { name: 'is cache-control: private', headers: () => [['cache-control', 'private']] },
      { name: 'is cache-control: no-store', headers: () => [['cache-control', 'no-store']] },
      { name: 'varies on Accept-Language', headers: () => [['vary', 'Accept-Language']] },
    ];
    for (const { name, headers } of perClient) {
      // @behaviour CACHE-016 CACHE-042
      test(`${variant.name}: a thrown Response that ${name} is never copied: each waiter runs the handler for its own`, async () => {
        const whos = ['ann', 'ben', 'cat', 'dan', 'eve'];
        const { coalesced, runs } = await throwWhileCoalesced(
          backend,
          variant,
          (request) => {
            const who = request.headers.get('x-who') ?? 'nobody';
            return new Response(`sign in, ${who}`, { status: 401, headers: [['x-who', who], ...headers(who)] });
          },
          whos.map((who) => ({ method: variant.method, headers: { 'x-who': who } }))
        );

        expect(runs).toEqual([CONCURRENT, 1]);
        for (const [i, response] of coalesced.entries()) {
          const who = whos[i]!;
          expect(response.status).toBe(401);
          expect(response.headers).toEqual(expect.arrayContaining([['x-who', who], ...headers(who)]));
          expect(response.headers.filter(([header]) => header === 'set-cookie')).toEqual(
            headers(who).filter(([header]) => header === 'set-cookie')
          );
          expect(response.body).toBe(isHead ? '' : `sign in, ${who}`);
        }
      });
    }

    // @behaviour CACHE-013 CACHE-008
    test(`${variant.name}: a thrown binary body is copied byte for byte for every waiter`, async () => {
      const everyByte = Uint8Array.from({ length: 256 }, (_, i) => 255 - i);
      const { coalesced, runs } = await throwWhileCoalesced(
        backend,
        variant,
        () => new Response(everyByte, { status: 500, headers: { 'content-type': 'application/octet-stream' } })
      );

      expect(runs).toEqual([1, 1]);
      for (const response of coalesced) {
        expect(response.status).toBe(500);
        expect(response.headers).toEqual(
          expect.arrayContaining([
            ['content-type', 'application/octet-stream'],
            ['content-length', '256'],
          ])
        );
        expect(response.body).toBe(isHead ? '' : Buffer.from(everyByte).toString('latin1'));
      }
    });

    // @behaviour CACHE-042 CACHE-013
    test(`${variant.name}: a thrown stream that errors before 64 KiB gives every waiter the 500 error body`, async () => {
      const { coalesced, runs } = await throwWhileCoalesced(backend, variant, () => {
        let pulls = 0;
        const failing = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (++pulls > 2) return controller.error(new Error('upstream reset'));
            controller.enqueue(letters(0, CHUNK));
          },
        });
        return new Response(failing, { status: 502 });
      });

      expect(runs).toEqual([1, 1]);
      for (const response of coalesced) {
        expect(response.status).toBe(500);
        if (!isHead) {
          expect(JSON.parse(response.body)).toMatchObject({ error: true, statusCode: 500 });
        }
      }
    });

    // @behaviour CACHE-013 CACHE-042
    test(`${variant.name}: a streamed thrown body of 64 KiB is copied whole for every waiter`, async () => {
      const { coalesced, alone, runs } = await throwWhileCoalesced(
        backend,
        variant,
        () => new Response(streamedLetters(COPIED_BODY_LIMIT), { status: 502, headers: { 'x-upstream': 'down' } })
      );

      expect(runs).toEqual([1, 1]);
      const body = new TextDecoder().decode(letters(0, COPIED_BODY_LIMIT));
      for (const response of coalesced) {
        expect(response.status).toBe(502);
        expect(response.headers).toContainEqual(['x-upstream', 'down']);
        expect(response.headers).toContainEqual(['content-length', String(COPIED_BODY_LIMIT)]);
        expect(response.body).toBe(isHead ? '' : body);
      }
      expect(alone.body).toBe(isHead ? '' : body);
    });

    // @behaviour CACHE-042
    test(`${variant.name}: a thrown body over 64 KiB is not copied: each waiter runs the handler for its own`, async () => {
      const size = COPIED_BODY_LIMIT + 1;
      const { coalesced, alone, runs } = await throwWhileCoalesced(
        backend,
        variant,
        () => new Response(streamedLetters(size), { status: 502, headers: { 'x-upstream': 'down' } })
      );

      expect(runs).toEqual([CONCURRENT, 1]);
      const body = new TextDecoder().decode(letters(0, size));
      for (const response of [...coalesced, alone]) {
        expect(response.status).toBe(502);
        expect(response.headers).toContainEqual(['x-upstream', 'down']);
        expect(response.body).toBe(isHead ? '' : body);
      }
    });

    // @behaviour CACHE-042
    test(`${variant.name}: a thrown stream that keeps sending past 64 KiB is never buffered whole: each request streams its own`, async () => {
      await using cache = backend.start();
      const gate = arrivalGate(CONCURRENT);
      const streams = { started: 0, cancelled: 0 };
      let runs = 0;
      let runsWhileParked = 0;
      await using app = await startApp({
        routes: [
          route({ method: 'GET', path: variant.route, expose: true, cache: 60 }, async () => {
            const run = ++runs;
            await gate.released();
            if (run === 1) runsWhileParked = runs;
            let sent = 0;
            const endless = new ReadableStream<Uint8Array>({
              start: () => void (streams.started += 1),
              pull(controller) {
                controller.enqueue(letters(sent, CHUNK));
                sent += CHUNK;
              },
              cancel: () => void (streams.cancelled += 1),
            });
            throw new Response(endless, { status: 503 });
          }),
        ],
        config: { before: [gate.before], cache: cache.cache },
      });

      const responses = await Promise.all(
        Array.from({ length: CONCURRENT }, () => app.fetch(variant.path('1'), { method: variant.method }))
      );
      expect(runsWhileParked).toBe(1); // the waiters were parked on the first run
      expect(streams.started).toBe(CONCURRENT); // then ran the handler, each for a stream of its own
      for (const response of responses) {
        expect(response.status).toBe(503);
        if (isHead) {
          expect(await response.text()).toBe('');
        } else {
          // Four times what Vector reads of a thrown body, from its first byte on.
          const length = 4 * COPIED_BODY_LIMIT;
          expect(await firstBytes(response, length)).toEqual(letters(0, length));
        }
      }
      await waitFor(() => streams.cancelled === CONCURRENT); // and each stream stops once its client is gone
    });
  }

  for (const variant of routerMatrix('/fails').filter(({ method }) => method === 'GET')) {
    // @behaviour CACHE-013 METHOD-005
    test(`${variant.name}: GET and HEAD waiters on one key all get the thrown response, HEAD without its body`, async () => {
      const methods = ['GET', 'HEAD', 'GET', 'HEAD', 'GET'];
      const { coalesced, runs } = await throwWhileCoalesced(
        backend,
        variant,
        () => APIError.conflict('version clash'),
        methods.map((method) => ({ method }))
      );

      expect(runs).toEqual([1, 1]); // HEAD is cached under its GET route's key, so all five shared one run
      const get = coalesced[0]!;
      expect(get.headers).toContainEqual(['content-length', String(Buffer.byteLength(get.body))]);
      for (const [i, response] of coalesced.entries()) {
        expect(response).toEqual({ ...get, body: methods[i] === 'HEAD' ? '' : get.body });
      }
    });
  }
});

describe('custom cache handlers', () => {
  // @behaviour CACHE-017
  test('the handler gets (key, factory, ttl) and factory() resolves to a plain envelope, never a Response', async () => {
    const seen: { key: unknown; ttl: unknown; value: unknown }[] = [];
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/hello', expose: true, cache: 30 }, () => ({ hello: 'world' }))],
      config: {
        cache: async (key, factory, ttl) => {
          const value = await factory();
          seen.push({ key, ttl, value });
          return value;
        },
      },
    });

    expect(await (await app.fetch('/hello')).json()).toEqual({ hello: 'world' });
    expect(seen).toHaveLength(1);
    const { key, ttl, value } = seen[0]!;
    expect(typeof key).toBe('string');
    expect(ttl).toBe(30);
    expect(value).not.toBeInstanceOf(Response);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    const envelope = value as CachedResponseEnvelope;
    expect(Object.keys(envelope).sort()).toEqual(['body', 'bodyEncoding', 'headers', 'status', 'statusText', 'v']);
    expect(envelope).toMatchObject({ v: 1, status: 200, body: '{"hello":"world"}', bodyEncoding: 'utf8' });
    expect(envelope.headers).toContainEqual(['content-type', 'application/json']);
    expect(JSON.parse(JSON.stringify(envelope))).toEqual(envelope);
  });

  // @behaviour CACHE-018 CACHE-008 CACHE-007
  test('a handler that stores JSON.stringify(envelope) and returns JSON.parse(...) serves identical responses', async () => {
    const store = new Map<string, string>();
    let factoryRuns = 0;
    const everyByte = Uint8Array.from({ length: 256 }, (_, i) => 255 - i);
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/json', expose: true, cache: 60 }, () =>
          createResponse(201, { list: [1, 'two', null] }, { statusText: 'Made', headers: { 'x-a': '1' } })
        ),
        route(
          { method: 'GET', path: '/png', expose: true, cache: 60 },
          () => new Response(everyByte, { headers: { 'content-type': 'image/png' } })
        ),
      ],
      config: {
        cache: async (key, factory) => {
          const hit = store.get(key);
          if (hit !== undefined) return JSON.parse(hit);
          factoryRuns += 1;
          const envelope = await factory();
          store.set(key, JSON.stringify(envelope));
          return envelope;
        },
      },
    });

    const view = async (path: string) => {
      const response = await app.fetch(path);
      return {
        status: response.status,
        statusText: response.statusText,
        type: response.headers.get('content-type'),
        xA: response.headers.get('x-a'),
        body: await bodyBytes(response),
      };
    };
    for (const path of ['/json', '/png']) {
      const miss = await view(path);
      expect(await view(path)).toEqual(miss);
    }
    expect((await view('/png')).body).toEqual([...everyByte]);
    expect(factoryRuns).toBe(2);
    const stored = [...store.values()].map((json) => JSON.parse(json) as CachedResponseEnvelope);
    expect(stored.map((envelope) => [envelope.status, envelope.statusText])).toContainEqual([201, 'Made']);
  });

  // @behaviour CACHE-019
  test('the envelope body is utf8 for textual content types and base64 for binary ones', async () => {
    const encodings = new Map<string, string>();
    const types = {
      json: 'application/json',
      text: 'text/plain; charset=utf-8',
      csv: 'text/csv',
      html: 'text/html',
      bytes: 'application/octet-stream',
      png: 'image/png',
    };
    await using app = await startApp({
      routes: Object.entries(types).map(([name, type]) =>
        route(
          { method: 'GET', path: `/${name}`, expose: true, cache: 60 },
          () => new Response(name === 'json' ? '{"a":1}' : 'abc', { headers: { 'content-type': type } })
        )
      ),
      config: {
        cache: async (key, factory) => {
          const envelope = (await factory()) as CachedResponseEnvelope;
          encodings.set(
            JSON.parse(key).find((part: string) => part.startsWith('/')),
            envelope.bodyEncoding
          );
          return envelope;
        },
      },
    });

    for (const name of Object.keys(types)) {
      expect(await (await app.fetch(`/${name}`)).text()).toBe(name === 'json' ? '{"a":1}' : 'abc');
    }
    expect(Object.fromEntries(encodings)).toEqual({
      '/json': 'utf8',
      '/text': 'utf8',
      '/csv': 'utf8',
      '/html': 'utf8',
      '/bytes': 'base64',
      '/png': 'base64',
    });
  });

  // @behaviour CACHE-020 CACHE-009 CACHE-011 CACHE-012
  test('for a non-cacheable response factory() rejects with UncacheableResult and the response is still served', async () => {
    const rejections: unknown[] = [];
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/cookie', expose: true, cache: 60 }, () =>
          createResponse(200, { ok: true }, { cookies: [{ name: 'sid', value: 'abc' }] })
        ),
        route({ method: 'GET', path: '/missing', expose: true, cache: 60 }, () =>
          createResponse(404, { found: false })
        ),
        route({ method: 'GET', path: '/private', expose: true, cache: 60 }, () =>
          createResponse(200, { mine: true }, { headers: { 'cache-control': 'private' } })
        ),
      ],
      config: {
        cache: async (_key, factory) => {
          try {
            return await factory();
          } catch (error) {
            rejections.push(error);
            throw error;
          }
        },
      },
    });

    const cookie = await app.fetch('/cookie');
    expect(cookie.status).toBe(200);
    expect(cookie.headers.getSetCookie()).toEqual(['sid=abc']);
    expect(await cookie.json()).toEqual({ ok: true });
    const missing = await app.fetch('/missing');
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ found: false });
    expect(await (await app.fetch('/private')).json()).toEqual({ mine: true });

    expect(rejections).toHaveLength(3);
    for (const rejection of rejections) expect(rejection).toBeInstanceOf(UncacheableResult);
  });

  // @behaviour CACHE-021
  test("the ttl handed to the handler is the route's TTL in seconds", async () => {
    const recorder = recordingHandler();
    await using app = await startApp({
      routes: [
        countedRoute('/a', 42, () => 'a').definition,
        countedRoute('/b', { ttl: 7 }, () => 'b').definition,
        countedRoute('/c', { ttl: 3600, key: 'c' }, () => 'c').definition,
      ],
      config: { cache: recorder.handler },
    });

    for (const path of ['/a', '/b', '/c']) await app.fetch(path);
    expect(recorder.calls.map((call) => call.ttl)).toEqual([42, 7, 3600]);
  });

  // @behaviour CACHE-022 CACHE-023 CACHE-024 CACHE-027 CACHE-030 CACHE-033
  test('every key is JSON.stringify of an array of parts naming method, route, key and identity', async () => {
    const recorder = recordingHandler();
    await using app = await startApp({
      routes: [
        countedRoute('/d/:id', 60, () => 'd').definition,
        countedRoute('/s/:id', { ttl: 60, key: 'ns' }, () => 's').definition,
        route({ method: 'POST', path: '/f', expose: true, cache: { ttl: 60, key: () => 'fn-key' } }, () => 'f'),
      ],
      config: {
        cache: recorder.handler,
        before: [
          (ctx) => {
            const id = ctx.request.headers.get('x-user');
            if (id) ctx.authUser = { id };
          },
        ],
      },
    });

    await app.fetch('/d/1?b=2&a=1');
    await app.fetch('/s/2?ignored=1', { headers: { 'x-user': 'alice' } });
    await app.fetch('/f', { method: 'POST' });
    const parts = recorder.calls.map((call) => {
      const parsed = JSON.parse(call.key);
      expect(Array.isArray(parsed)).toBe(true);
      expect(JSON.stringify(parsed)).toBe(call.key);
      return parsed as unknown[];
    });

    expect(parts[0]).toEqual(expect.arrayContaining(['GET', '/d/:id', '/d/1', 'anonymous']));
    expect(parts[0]!.some((part) => typeof part === 'string' && part.includes('a=1&b=2'))).toBe(true);
    expect(parts[1]).toEqual(expect.arrayContaining(['GET', '/s/:id', 'ns', 'user:alice']));
    expect(JSON.stringify(parts[1])).not.toContain('ignored');
    expect(parts[2]).toEqual(expect.arrayContaining(['POST', '/f', 'fn-key', 'anonymous']));
  });
});

describe('keys never collide across routes', () => {
  const cases: { name: string; cache: CacheOptions; routes: ['GET' | 'POST', string][] }[] = [
    {
      name: 'two routes using the same string key',
      cache: { ttl: 60, key: 'k' },
      routes: [
        ['GET', '/a'],
        ['GET', '/b'],
      ],
    },
    {
      name: 'two routes returning the same function key',
      cache: { ttl: 60, key: () => 'same' },
      routes: [
        ['GET', '/a'],
        ['GET', '/b'],
      ],
    },
    {
      name: 'two methods on one path returning the same function key',
      cache: { ttl: 60, key: () => 'same' },
      routes: [
        ['GET', '/x'],
        ['POST', '/x'],
      ],
    },
  ];
  for (const { name, cache, routes } of cases) {
    // @behaviour CACHE-025 CACHE-027 CACHE-028
    test(`${name} keep their own entries`, async () => {
      const runs: Record<string, number> = {};
      await using app = await startApp({
        routes: routes.map(([method, path]) =>
          route({ method, path, expose: true, cache }, () => {
            const label = `${method} ${path}`;
            runs[label] = (runs[label] ?? 0) + 1;
            return { route: label };
          })
        ),
      });

      for (let round = 0; round < 2; round += 1) {
        for (const [method, path] of routes) {
          expect(await (await app.fetch(path, { method })).json()).toEqual({ route: `${method} ${path}` });
        }
      }
      expect(Object.values(runs)).toEqual([1, 1]); // each route filled its own entry once
    });
  }
});

describe('cache poisoning defenses', () => {
  test('negotiated Content-Encoding: gzip + Vary: Accept-Encoding is not cached and never poisons identity clients', async () => {
    const payload = JSON.stringify({ secret: 'plain-text-payload' });
    const gzipped = Bun.gzipSync(new TextEncoder().encode(payload));
    let runs = 0;

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/negotiated', expose: true, cache: 60 }, (ctx) => {
          runs += 1;
          const acceptEncoding = ctx.request.headers.get('accept-encoding') ?? '';
          if (acceptEncoding.includes('gzip')) {
            return new Response(gzipped, {
              status: 200,
              headers: {
                'content-type': 'application/json',
                'content-encoding': 'gzip',
                vary: 'Accept-Encoding',
              },
            });
          }
          return new Response(payload, {
            status: 200,
            headers: {
              'content-type': 'application/json',
              vary: 'Accept-Encoding',
            },
          });
        }),
      ],
    });

    // First request negotiates gzip: served compressed, NOT stored in cache.
    const gzipRes = await app.fetch('/negotiated', { headers: { 'accept-encoding': 'gzip' } });
    expect(gzipRes.status).toBe(200);
    expect(await gzipRes.text()).toBe(payload);
    expect(runs).toBe(1);

    // Second request demands identity: must NOT receive poisoned gzipped bytes.
    const identityRes = await app.fetch('/negotiated', { headers: { 'accept-encoding': 'identity' } });
    expect(identityRes.status).toBe(200);
    expect(identityRes.headers.get('content-encoding')).toBeNull();
    expect(await identityRes.text()).toBe(payload);
    expect(runs).toBe(2);

    // Uncompressed response with Vary: Accept-Encoding IS cached (CACHE-041).
    const identityHit = await app.fetch('/negotiated', { headers: { 'accept-encoding': 'identity' } });
    expect(identityHit.status).toBe(200);
    expect(await identityHit.text()).toBe(payload);
    expect(runs).toBe(2);
  });

  test.each([
    { label: 'null body', makeHeadBody: (): string | Uint8Array | null => null },
    { label: 'empty string body', makeHeadBody: (): string | Uint8Array | null => '' },
    { label: 'empty Uint8Array body', makeHeadBody: (): string | Uint8Array | null => new Uint8Array(0) },
  ])('cold-cache HEAD returning $label on 200 does not poison subsequent GETs on native or JS routers', async ({
    makeHeadBody,
  }) => {
    const jsonBody = '{"ok":true}';
    const runs = { head: 0, get: 0 };

    const handler = (ctx: { request: Request }) => {
      if (ctx.request.method === 'HEAD') {
        runs.head += 1;
        return new Response(makeHeadBody(), {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-length': String(jsonBody.length),
          },
        });
      }
      runs.get += 1;
      return new Response(jsonBody, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };

    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/head-aware', expose: true, cache: 60 }, handler),
        route({ method: 'GET', path: '/head-aware/:id', expose: true, cache: 60 }, handler),
      ],
    });

    // Native router (`/head-aware`), param route (`/head-aware/1`), and JS trailing-slash (`/head-aware/2/`).
    for (const path of ['/head-aware', '/head-aware/1', '/head-aware/2/']) {
      const headRes = await app.fetch(path, { method: 'HEAD' });
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get('content-length')).toBe(String(jsonBody.length));
      expect(await headRes.text()).toBe('');

      const getRes = await app.fetch(path, { method: 'GET' });
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ ok: true });

      const cachedGetRes = await app.fetch(path, { method: 'GET' });
      expect(cachedGetRes.status).toBe(200);
      expect(await cachedGetRes.json()).toEqual({ ok: true });
    }
    expect(runs.head).toBe(3);
    expect(runs.get).toBe(3);
  });
});

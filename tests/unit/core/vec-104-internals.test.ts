// Unit tests for the internals behind VEC-104's fixes; the HTTP behaviour (including the restart,
// in-flight and bounded-body cases of `ctx.clientIp`) is covered in tests/integration/audit/vec-104-*.test.ts.
// - validateServerConfig(): names the rejected option (docs/configuration.md).
// - decodeParam(): decodes a JS-matched param like Bun's native router (U+FFFD for malformed escapes).
// - ctx.clientIp: asks the server only when read, once, and can be overridden (docs/routing.md).
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { validateServerConfig } from '../../../src/core/config-normalizer';
import { decodeParam } from '../../../src/core/request-input';
import { createContext } from '../../../src/core/request-pipeline';
import { VectorRouter } from '../../../src/core/router';
import { MiddlewareManager } from '../../../src/middleware/manager';
import type { VectorConfig } from '../../../src/types';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const R = '\uFFFD';

describe('validateServerConfig', () => {
  test('accepts an unset config and names the option it rejects', () => {
    expect(() => validateServerConfig({})).not.toThrow();
    for (const [name, value] of [
      ['maxRequestBodySize', -1],
      ['idleTimeout', 256],
      ['routeExcludePatterns', ['*.test.ts', 1]],
    ] as const) {
      expect(() => validateServerConfig({ [name]: value } as unknown as VectorConfig)).toThrow(`Invalid ${name}`);
    }
  });
});

describe('decodeParam', () => {
  // Expected values are what Bun's native router gives for the same path segment.
  test.each([
    ['%ZZ', R],
    ['100%', `100${R}`],
    ['%4', `${R}4`],
    ['%E0%A4%A', `${R}${R}A`],
    ['caf%C3%A9%FF', `café${R}`],
    ['%C0%AF', R],
    ['%ED%A0%80x', `${R}x`],
    ['%F0%9F%98%80%80', `\u{1F600}${R}`],
    ['a%2Fb', 'a/b'],
  ])('%p decodes to %p', (raw, decoded) => {
    expect(decodeParam(raw)).toBe(decoded);
  });

  test('property: never throws, matches decodeURIComponent on well-formed input, keeps text without "%"', () => {
    fc.assert(
      fc.property(fc.string(), (text) => {
        expect(decodeParam(encodeURIComponent(text.replace(/[\uD800-\uDFFF]/g, '')))).toBe(
          text.replace(/[\uD800-\uDFFF]/g, '')
        );
        const decoded = decodeParam(text);
        if (!text.includes('%')) {
          expect(decoded).toBe(text);
        }
      }),
      { numRuns }
    );
  });
});

describe('ctx.clientIp', () => {
  /** A server stand-in that records the requests it is asked about. */
  const recordingServer = (address: string) => {
    const asked: Request[] = [];
    return { asked, requestIP: (request: Request) => (asked.push(request), { address }) };
  };

  test('the server is not asked until clientIp is read, then once, about the request as received', () => {
    const request = new Request('http://localhost/');
    const server = recordingServer('10.0.0.1');
    const context = createContext(request as never, { server });
    context.request = new Request('http://localhost/replaced') as never;
    expect(server.asked.length).toBe(0);

    expect(context.clientIp).toBe('10.0.0.1');
    expect(context.clientIp).toBe('10.0.0.1');
    expect(server.asked.length).toBe(1);
    expect(server.asked[0]).toBe(request);
  });

  test('is null without a server, and an assignment overrides it without asking the server', () => {
    expect(createContext(new Request('http://localhost/') as never, {}).clientIp).toBeNull();

    const server = recordingServer('10.0.0.1');
    const context = createContext(new Request('http://localhost/') as never, { server });
    context.clientIp = '203.0.113.7';
    expect(context.clientIp).toBe('203.0.113.7');
    expect(server.asked.length).toBe(0);
  });
});

describe('resolveParamRouteParams native percent fallback', () => {
  test('falls back to decodeParam when native request.params contains "%", and keeps fast path otherwise', async () => {
    const router = new VectorRouter(new MiddlewareManager(), new AuthManager(), new CacheManager());
    router.route({ method: 'GET', path: '/items/:id', expose: true }, (ctx) => ({ id: ctx.params.id }));

    const malformedReq = new Request('http://localhost/items/%ZZ');
    Object.defineProperty(malformedReq, 'params', { value: { id: '%ZZ' } });
    const malformedRes = await router.handle(malformedReq);
    expect(await malformedRes.json()).toEqual({ id: R });

    const cleanReq = new Request('http://localhost/items/abc');
    Object.defineProperty(cleanReq, 'params', { value: { id: 'abc' } });
    const cleanRes = await router.handle(cleanReq);
    expect(await cleanRes.json()).toEqual({ id: 'abc' });
  });
});

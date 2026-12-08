// Unit tests for the internals behind VEC-104's fixes; the HTTP behaviour is covered end to end in
// tests/integration/audit/vec-104-*.test.ts.
// - validateServerConfig(): rejects a negative/NaN/non-number maxRequestBodySize, an idleTimeout outside
//   Bun's 0-255 whole seconds and a non-array routeExcludePatterns (docs/configuration.md).
// - decodeParam(): decodes a JS-matched param like Bun's native router (U+FFFD for malformed escapes).
// - ctx.clientIp: read through the router's server on first access, `null` without one.
import { describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import * as fc from 'fast-check';
import { validateServerConfig } from '../../../src/core/config-normalizer';
import { decodeParam } from '../../../src/core/request-input';
import { createContext } from '../../../src/core/request-pipeline';
import type { VectorConfig } from '../../../src/types';
import { makeRouter } from '../../helpers/router';

// Default ~100 runs in PR CI; nightly sets FC_NUM_RUNS (e.g. 2000).
const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const R = '�';

describe('validateServerConfig', () => {
  test('accepts unset options and valid values, including 0 and Infinity for the body size', () => {
    for (const config of [
      {},
      { maxRequestBodySize: 0, idleTimeout: 0, routeExcludePatterns: [] },
      { maxRequestBodySize: Number.POSITIVE_INFINITY, idleTimeout: 255, routeExcludePatterns: ['*.test.ts'] },
      { maxRequestBodySize: 1024, idleTimeout: 60 },
    ] satisfies VectorConfig[]) {
      expect(() => validateServerConfig(config)).not.toThrow();
    }
  });

  test.each([
    ['maxRequestBodySize', -1],
    ['maxRequestBodySize', Number.NaN],
    ['maxRequestBodySize', Number.NEGATIVE_INFINITY],
    ['maxRequestBodySize', '1024'],
    ['maxRequestBodySize', null],
    ['idleTimeout', -1],
    ['idleTimeout', 256],
    ['idleTimeout', 1.5],
    ['idleTimeout', Number.NaN],
    ['idleTimeout', '60'],
    ['routeExcludePatterns', '*.test.ts'],
    ['routeExcludePatterns', ['*.test.ts', 1]],
  ] as const)('rejects %s: %p with a ConfigurationError naming it', (name, value) => {
    const config = { [name]: value } as unknown as VectorConfig;
    expect(() => validateServerConfig(config)).toThrow(
      expect.objectContaining({ name: 'ConfigurationError', code: 'CONFIG_ERROR' })
    );
    expect(() => validateServerConfig(config)).toThrow(`Invalid ${name}`);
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
  const fakeServer = (address: string | null) => {
    const seen: Request[] = [];
    const server = {
      requestIP: (request: Request) => {
        seen.push(request);
        return address === null ? null : { address, family: 'IPv4', port: 1234 };
      },
    } as unknown as Server<undefined>;
    return { server, seen };
  };

  test('is null without a resolver and resolved once, from the received request, with one', () => {
    const request = new Request('http://localhost/');
    expect(createContext(request as never, {}).clientIp).toBeNull();

    const resolved: Request[] = [];
    const context = createContext(request as never, {
      clientIpRuntime: { resolve: (r) => (resolved.push(r), '10.0.0.1') },
    });
    context.request = new Request('http://localhost/replaced') as never;
    expect([context.clientIp, context.clientIp]).toEqual(['10.0.0.1', '10.0.0.1']);
    expect(resolved).toEqual([request]);
  });

  test('the router answers it from the current server, and forgets only the server it is told to release', async () => {
    const { router, middleware } = makeRouter();
    const seenIps: unknown[] = [];
    middleware.addFinally((response, ctx) => {
      seenIps.push(ctx.clientIp);
      return response;
    });
    router.route({ method: 'GET', path: '/ip', expose: true }, async (ctx) => ({ ip: ctx.clientIp }));
    const get = async (path: string) => (await router.handle(new Request(`http://localhost${path}`))).status;

    expect(await get('/ip')).toBe(200);

    const first = fakeServer('10.0.0.1');
    router.setServer(first.server);
    expect(await get('/ip')).toBe(200);
    expect(await get('/missing')).toBe(404);

    const second = fakeServer(null);
    router.setServer(second.server);
    router.releaseServer(first.server);
    expect(await get('/ip')).toBe(200);

    router.releaseServer(second.server);
    expect(await get('/ip')).toBe(200);

    expect(seenIps).toEqual([null, '10.0.0.1', '10.0.0.1', null, null]);
    expect(first.seen).toHaveLength(2);
    expect(second.seen).toHaveLength(1);
  });
});

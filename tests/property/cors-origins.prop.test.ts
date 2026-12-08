// Property suite: CORS origin matching and credentials in `cors(config)` (src/utils/cors.ts), the
// per-request handlers the router uses for origin lists and predicates. For a single origin, an origin
// list and an origin predicate, each with `credentials` on and off, request origins are near misses of
// an allowed origin: the exact origin, prefix and suffix extensions (`https://app.example.com.evil.net`,
// `https://evilapp.example.com`), a subdomain, another or a dropped port, another scheme, other letter
// case, a truncation, `null`. Every fixed near miss is checked against every config kind; a fast-check
// tail adds random origins and random predicate answers. On `preflight` and on `corsify`:
// - `Access-Control-Allow-Origin` is the request origin exactly when the origin is allowed (equal to the
//   configured string, in the list, or accepted by the predicate), and absent otherwise;
// - `Access-Control-Allow-Credentials: true` is sent exactly when `credentials` is on and the origin is
//   allowed;
// - `Vary: Origin` is always sent, since the answer depends on the origin;
// - without an `Origin` header, a list or predicate config sends no `Access-Control-Allow-Origin`.
// (The server does not go through `cors()` for a single string origin: it sends that origin as a static
// header on every response, which a browser honours only for that origin. That path is not tested here.)
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { normalizeCorsOptions } from '../../src/core/cors-runtime';
import { cors } from '../../src/utils/cors';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

const ALLOWED = ['https://app.example.com', 'http://localhost:3000', 'https://a.io'] as const;
const OTHER = 'https://other.example';

/** `allowed` and origins a browser could send that differ from it by a little. */
function nearMisses(allowed: string): string[] {
  const url = new URL(allowed);
  const scheme = `${url.protocol}//`;
  const host = url.host;
  const otherScheme = url.protocol === 'https:' ? 'http://' : 'https://';
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  return [
    ...new Set([
      allowed,
      ...['.evil.net', 'x', '-evil', '.', ':8443', '/', '%2e'].map((suffix) => `${allowed}${suffix}`),
      ...['evil', 'evil.', 'x-', 'www.', 'a.b.'].map((prefix) => `${scheme}${prefix}${host}`),
      `${otherScheme}${host}`,
      `${scheme}${url.hostname}:${url.port === '' ? '8080' : Number(url.port) + 1}`,
      `${scheme}${url.hostname}:${url.port === '' ? defaultPort : '80'}`,
      `${scheme}${url.hostname}`,
      `${url.protocol.toUpperCase()}//${host}`,
      `${scheme}${host.toUpperCase()}`,
      allowed.slice(0, -1),
      'null',
    ]),
  ];
}

type Config =
  | { kind: 'string'; origin: string }
  | { kind: 'list'; origin: string[] }
  | { kind: 'predicate'; origin: (origin: string) => boolean };

/** Fixed configs that allow `allowed`: the string, lists with and without other entries, an exact predicate. */
function fixedConfigs(allowed: string): Config[] {
  const others = ALLOWED.filter((other) => other !== allowed);
  return [
    { kind: 'string', origin: allowed },
    { kind: 'list', origin: [allowed] },
    { kind: 'list', origin: [OTHER, allowed, ...others] },
    { kind: 'predicate', origin: (origin) => origin === allowed },
  ];
}

/** A random config that allows `allowed` (the predicate also answers for any other origin, at random). */
function configFor(allowed: string): fc.Arbitrary<Config> {
  return fc.oneof(
    fc.constant<Config>({ kind: 'string', origin: allowed }),
    fc
      .subarray([...ALLOWED.filter((other) => other !== allowed), OTHER])
      .chain((others) => fc.shuffledSubarray([...others, allowed], { minLength: others.length + 1 }))
      .map((origin): Config => ({ kind: 'list', origin })),
    fc
      .func(fc.boolean())
      .map((answer): Config => ({ kind: 'predicate', origin: (origin) => origin === allowed || answer(origin) }))
  );
}

function isAllowed(config: Config, origin: string): boolean {
  if (config.kind === 'string') return origin === config.origin;
  if (config.kind === 'list') return config.origin.includes(origin);
  return config.origin(origin);
}

/** The CORS headers `preflight` and `corsify` send for a request with `origin` (or none). */
function corsHeaders(config: Config, credentials: boolean, origin: string | null) {
  const handlers = cors(normalizeCorsOptions({ origin: config.origin, credentials }));
  const headers: Record<string, string> = origin === null ? {} : { origin };
  const preflight = handlers.preflight(
    new Request('http://localhost/x', {
      method: 'OPTIONS',
      headers: { ...headers, 'access-control-request-method': 'GET' },
    })
  );
  const actual = handlers.corsify(new Response('ok'), new Request('http://localhost/x', { headers }));
  return (
    [
      ['preflight', preflight],
      ['actual', actual],
    ] as const
  ).map(([kind, response]) => ({
    kind,
    allowOrigin: response.headers.get('access-control-allow-origin'),
    allowCredentials: response.headers.get('access-control-allow-credentials'),
    varyOrigin: /(^|,\s*)origin(\s*,|$)/i.test(response.headers.get('vary') ?? ''),
  }));
}

function expectMatching(config: Config, credentials: boolean, origin: string): void {
  const allowed = isAllowed(config, origin);
  const label = { config: config.kind, list: config.kind === 'list' ? config.origin : undefined, credentials, origin };
  for (const sent of corsHeaders(config, credentials, origin)) {
    expect({ ...label, ...sent }).toEqual({
      ...label,
      kind: sent.kind,
      allowOrigin: allowed ? origin : null,
      allowCredentials: allowed && credentials ? 'true' : null,
      varyOrigin: true,
    });
  }
}

describe('CORS origins and credentials (property)', () => {
  // @behaviour CORS-003 CORS-005 CORS-006 CORS-007 CORS-008
  it('every near miss of an allowed origin, for every config kind and credentials setting, gets exactly the headers its match earns', () => {
    let cases = 0;
    for (const allowed of ALLOWED) {
      for (const config of fixedConfigs(allowed)) {
        for (const credentials of [false, true]) {
          for (const origin of nearMisses(allowed)) {
            expectMatching(config, credentials, origin);
            cases += 1;
          }
        }
      }
    }
    expect(cases).toBeGreaterThan(400);
  });

  // @behaviour CORS-003 CORS-005 CORS-006 CORS-007 CORS-008
  it('random origins and random predicate answers get exactly the headers their match earns', () => {
    const scenario = fc.constantFrom(...ALLOWED).chain((allowed) =>
      fc.record({
        config: configFor(allowed),
        credentials: fc.boolean(),
        origin: fc.oneof(
          fc.constantFrom(...nearMisses(allowed)),
          fc.webUrl({ withQueryParameters: false, withFragments: false }).map((u) => new URL(u).origin)
        ),
      })
    );
    fc.assert(
      fc.property(scenario, ({ config, credentials, origin }) => expectMatching(config, credentials, origin)),
      params
    );
  });

  // @behaviour CORS-005 CORS-006 CORS-007
  it('a request without an Origin header gets no Access-Control-Allow-Origin from a list or predicate config', () => {
    const configs: Config[] = [
      ...ALLOWED.flatMap((allowed) => fixedConfigs(allowed).filter((config) => config.kind !== 'string')),
      { kind: 'predicate', origin: () => true },
    ];
    for (const config of configs) {
      for (const credentials of [false, true]) {
        const label = { config: config.kind, list: config.kind === 'list' ? config.origin : undefined, credentials };
        for (const sent of corsHeaders(config, credentials, null)) {
          expect({ ...label, ...sent }).toEqual({
            ...label,
            kind: sent.kind,
            allowOrigin: null,
            allowCredentials: null,
            varyOrigin: true,
          });
        }
      }
    }
  });
});

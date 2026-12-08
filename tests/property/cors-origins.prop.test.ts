// Property suite: CORS origin matching and credentials (src/utils/cors.ts). For a single origin, an
// origin list and an origin predicate, each with `credentials` on and off, request origins are derived
// from an allowed origin so that near misses come up all the time: the exact origin, prefix and suffix
// extensions (`https://app.example.com.evil.net`, `https://evilapp.example.com`), a subdomain, another
// port or scheme, other letter case, a truncation, `null`. On both a preflight and an actual response:
// - `Access-Control-Allow-Origin` is the request origin exactly when the origin is allowed (equal to the
//   configured string, in the list, or accepted by the predicate), and absent otherwise;
// - `Access-Control-Allow-Credentials: true` is sent exactly when `credentials` is on and the origin is
//   allowed;
// - `Vary: Origin` is always sent, since the answer depends on the origin.
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { normalizeCorsOptions } from '../../src/core/cors-runtime';
import { cors } from '../../src/utils/cors';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

const ALLOWED = ['https://app.example.com', 'http://localhost:3000', 'https://a.io'] as const;

/** Origins a browser could send that differ from `allowed` by a little, plus `allowed` itself. */
function nearOrigins(allowed: string): fc.Arbitrary<string> {
  const url = new URL(allowed);
  const scheme = `${url.protocol}//`;
  const host = url.host;
  const otherScheme = url.protocol === 'https:' ? 'http://' : 'https://';
  return fc.oneof(
    fc.constant(allowed),
    fc.constantFrom('.evil.net', 'x', '-evil', '.', ':8443', '/', '%2e').map((suffix) => `${allowed}${suffix}`),
    fc.constantFrom('evil', 'evil.', 'x-', 'www.').map((prefix) => `${scheme}${prefix}${host}`),
    fc.constant(`${otherScheme}${host}`),
    fc.constant(`${scheme}${url.hostname}:${url.port === '' ? '8080' : Number(url.port) + 1}`),
    fc.constant(`${url.protocol.toUpperCase()}//${host}`),
    fc.constant(`${scheme}${host.toUpperCase()}`),
    fc.constant(allowed.slice(0, -1)),
    fc.constant('null'),
    fc.webUrl({ withQueryParameters: false, withFragments: false }).map((u) => new URL(u).origin)
  );
}

type Config =
  | { kind: 'string'; origin: string }
  | { kind: 'list'; origin: string[] }
  | { kind: 'predicate'; origin: (origin: string) => boolean };

/** A config that allows `allowed` (the predicate also answers for any other origin, at random). */
function configFor(allowed: string): fc.Arbitrary<Config> {
  return fc.oneof(
    fc.constant<Config>({ kind: 'string', origin: allowed }),
    fc
      .subarray([...ALLOWED.filter((other) => other !== allowed), 'https://other.example'])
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

const scenario = fc
  .constantFrom(...ALLOWED)
  .chain((allowed) =>
    fc.record({ config: configFor(allowed), credentials: fc.boolean(), origin: nearOrigins(allowed) })
  );

describe('CORS origins and credentials (property)', () => {
  // @behaviour CORS-003 CORS-005 CORS-006 CORS-007 CORS-008
  it('a preflight and an actual response allow exactly the configured origins, with credentials only for them', () => {
    fc.assert(
      fc.property(scenario, ({ config, credentials, origin }) => {
        const handlers = cors(normalizeCorsOptions({ origin: config.origin, credentials }));
        const preflight = handlers.preflight(
          new Request('http://localhost/x', {
            method: 'OPTIONS',
            headers: { origin, 'access-control-request-method': 'GET' },
          })
        );
        const actual = handlers.corsify(new Response('ok'), new Request('http://localhost/x', { headers: { origin } }));
        const allowed = isAllowed(config, origin);
        for (const [kind, response] of [
          ['preflight', preflight],
          ['actual', actual],
        ] as const) {
          const label = { kind, config: config.kind, credentials, origin };
          expect({
            ...label,
            allowOrigin: response.headers.get('access-control-allow-origin'),
            allowCredentials: response.headers.get('access-control-allow-credentials'),
            varyOrigin: /(^|,\s*)origin(\s*,|$)/i.test(response.headers.get('vary') ?? ''),
          }).toEqual({
            ...label,
            allowOrigin: allowed ? origin : null,
            allowCredentials: allowed && credentials ? 'true' : null,
            varyOrigin: true,
          });
        }
      }),
      params
    );
  });
});

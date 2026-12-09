// Route auth -> OpenAPI security in `/openapi.json` of real servers, and what `openapi.auth` does not
// change at runtime. Documented contract: docs/openapi.md ("Route Auth -> OpenAPI Security"),
// docs/configuration.md (`openapi.auth`) and docs/routing.md ("Authentication").
import { describe, expect, test } from 'bun:test';
import {
  AuthKind,
  HttpAuthScheme,
  type OpenAPISecurityScheme,
  OpenApiSecuritySchemeType,
  type ProtectedHandler,
  route,
} from '../../../src/index';
import { authenticate, startApp, users } from '../../harness';
import { fetchValidDocument, openapiWarnings } from '../../helpers/openapi-assert';

type Json = Record<string, any>;

const ok = () => ({ ok: true });

/** The scheme objects Vector emits by default, keyed by their default component name. */
const DEFAULT_SCHEMES: Record<AuthKind, [string, Json]> = {
  [AuthKind.ApiKey]: ['apiKeyAuth', { type: 'apiKey', name: 'X-API-Key', in: 'header' }],
  [AuthKind.HttpBasic]: ['basicAuth', { type: 'http', scheme: 'basic' }],
  [AuthKind.HttpBearer]: ['bearerAuth', { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }],
  [AuthKind.HttpDigest]: ['digestAuth', { type: 'http', scheme: 'digest' }],
  [AuthKind.OAuth2]: [
    'oauth2Auth',
    {
      type: 'oauth2',
      flows: {
        authorizationCode: {
          authorizationUrl: 'https://example.com/oauth/authorize',
          tokenUrl: 'https://example.com/oauth/token',
          scopes: {},
        },
      },
    },
  ],
  [AuthKind.OpenIdConnect]: [
    'openIdConnectAuth',
    { type: 'openIdConnect', openIdConnectUrl: 'https://example.com/.well-known/openid-configuration' },
  ],
  [AuthKind.MutualTls]: ['mutualTlsAuth', { type: 'mutualTLS' }],
};

describe('operation security', () => {
  // mutualTLS exists only in OpenAPI 3.1, so every kind is checked on a 3.1 target.
  // @behaviour OAS-040 OAS-046
  test.each(
    Object.values(AuthKind)
  )('auth: AuthKind.%s emits exactly that scheme and only that scheme component', async (kind) => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/guarded', expose: true, auth: kind }, ok),
        route({ method: 'GET', path: '/open', expose: true }, ok),
      ],
      config: { development: true, auth: authenticate, openapi: { target: 'draft-2020-12' } },
    });
    const doc = await fetchValidDocument(app);
    const [name, scheme] = DEFAULT_SCHEMES[kind];

    expect(doc.paths['/guarded'].get.security).toEqual([{ [name]: [] }]);
    expect(doc.paths['/open'].get).not.toHaveProperty('security');
    expect(doc.components.securitySchemes).toEqual({ [name]: scheme });
  });

  // @behaviour OAS-040
  test('openapi-3.0 has no mutualTLS: the route gets no security and the scheme is left out, with a warning', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/mtls', expose: true, auth: AuthKind.MutualTls }, ok),
        route({ method: 'GET', path: '/basic', expose: true, auth: AuthKind.HttpBasic }, ok),
      ],
      config: { development: true, auth: authenticate },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/mtls'].get).not.toHaveProperty('security');
    expect(doc.components.securitySchemes).toEqual({ basicAuth: { type: 'http', scheme: 'basic' } });
    expect(openapiWarnings(app)).toContainEqual(
      expect.stringContaining('/mtls: AuthKind.MutualTls ("mutualTLS") is only supported in OpenAPI 3.1.0')
    );
  });

  // @behaviour OAS-041 OAS-046
  test('auth: false and no auth emit no security; no auth route means no securitySchemes', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/off', expose: true, auth: false }, ok),
        route({ method: 'GET', path: '/unset', expose: true }, ok),
      ],
      config: { development: true, auth: authenticate },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/off'].get).not.toHaveProperty('security');
    expect(doc.paths['/unset'].get).not.toHaveProperty('security');
    expect(doc).not.toHaveProperty('components');
  });

  // @behaviour OAS-046
  test('kinds used only by undocumented routes (openapi: false, expose: false) get no scheme', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/hidden', expose: true, openapi: false, auth: AuthKind.HttpBasic }, ok),
        route({ method: 'GET', path: '/forbidden', expose: false, auth: AuthKind.ApiKey }, ok),
        route({ method: 'GET', path: '/digest', expose: true, auth: AuthKind.HttpDigest }, ok),
      ],
      config: { development: true, auth: authenticate },
    });
    const doc = await fetchValidDocument(app);

    expect(Object.keys(doc.paths)).toEqual(['/digest']);
    expect(Object.keys(doc.components.securitySchemes)).toEqual(['digestAuth']);
  });
});

describe('the scheme of auth: true routes', () => {
  // @behaviour OAS-044
  test('auth: true with no promotion and no defaultKind is HttpBearer', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/me', expose: true, auth: true }, ok)],
      config: { development: true, auth: authenticate },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/me'].get.security).toEqual([{ bearerAuth: [] }]);
    expect(doc.components.securitySchemes).toEqual({
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    });
  });

  // @behaviour OAS-043
  test('openapi.auth.defaultKind is the scheme of auth: true routes; explicit kinds keep theirs', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/me', expose: true, auth: true }, ok),
        route({ method: 'GET', path: '/basic', expose: true, auth: AuthKind.HttpBasic }, ok),
      ],
      config: { development: true, auth: authenticate, openapi: { auth: { defaultKind: AuthKind.ApiKey } } },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/me'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect(doc.paths['/basic'].get.security).toEqual([{ basicAuth: [] }]);
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual(['apiKeyAuth', 'basicAuth']);
  });

  // @behaviour OAS-042 OAS-043
  test('defaults.route.auth: AuthKind.X covers routes that omit auth and rewrites auth: true, before defaultKind', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/omitted', expose: true }, ok),
        route({ method: 'GET', path: '/true', expose: true, auth: true }, ok),
        route({ method: 'GET', path: '/basic', expose: true, auth: AuthKind.HttpBasic }, ok),
        route({ method: 'GET', path: '/public', expose: true, auth: false }, ok),
      ],
      config: {
        development: true,
        auth: authenticate,
        defaults: { route: { auth: AuthKind.ApiKey } },
        openapi: { auth: { defaultKind: AuthKind.HttpDigest } },
      },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/omitted'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect(doc.paths['/true'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect(doc.paths['/basic'].get.security).toEqual([{ basicAuth: [] }]);
    expect(doc.paths['/public'].get).not.toHaveProperty('security');
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual(['apiKeyAuth', 'basicAuth']);
    // The promoted routes are authenticated at runtime too.
    expect((await app.fetch('/omitted')).status).toBe(401);
    expect((await app.fetch('/omitted', { headers: users.alice.headers })).status).toBe(200);
  });

  // @behaviour OAS-045
  test('an auth value that is not true, false or an AuthKind falls back to the default kind, with a warning', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/odd', expose: true, auth: 'Session' as unknown as AuthKind }, ok)],
      config: { development: true, auth: authenticate, openapi: { auth: { defaultKind: AuthKind.HttpBasic } } },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/odd'].get.security).toEqual([{ basicAuth: [] }]);
    expect(openapiWarnings(app)).toContainEqual(
      expect.stringContaining(
        '[OpenAPI] /odd: unexpected route auth value "Session" (expected true, false or an AuthKind); falling back to the default scheme "HttpBasic".'
      )
    );
    // At runtime it is still an authenticated route.
    expect((await app.fetch('/odd')).status).toBe(401);
  });

  // @behaviour OAS-045 OAS-063
  test('outside development the fallback still applies but nothing is logged', async () => {
    await using app = await startApp({
      routes: [route({ method: 'GET', path: '/odd', expose: true, auth: 7 as unknown as AuthKind }, ok)],
      config: { development: false, auth: authenticate, openapi: true },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/odd'].get.security).toEqual([{ bearerAuth: [] }]);
    expect(openapiWarnings(app)).toEqual([]);
  });
});

describe('openapi.auth customisation', () => {
  // @behaviour OAS-047
  test('securitySchemeNames renames the component key and the operation reference', async () => {
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/me', expose: true, auth: true }, ok),
        route({ method: 'GET', path: '/key', expose: true, auth: AuthKind.ApiKey }, ok),
      ],
      config: {
        development: true,
        auth: authenticate,
        openapi: {
          auth: { securitySchemeNames: { [AuthKind.HttpBearer]: '  BearerAuth  ', [AuthKind.ApiKey]: '  ' } },
        },
      },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/me'].get.security).toEqual([{ BearerAuth: [] }]);
    // A blank name keeps the default.
    expect(doc.paths['/key'].get.security).toEqual([{ apiKeyAuth: [] }]);
    expect(Object.keys(doc.components.securitySchemes).sort()).toEqual(['BearerAuth', 'apiKeyAuth']);
    expect(doc.components.securitySchemes.BearerAuth).toEqual(DEFAULT_SCHEMES[AuthKind.HttpBearer][1]);
  });

  // @behaviour OAS-048
  test('securitySchemes sets the scheme object for a kind', async () => {
    const bearer = {
      type: OpenApiSecuritySchemeType.Http,
      scheme: HttpAuthScheme.Bearer,
      bearerFormat: 'opaque',
      description: 'Session token from /login.',
    };
    const oidc = {
      type: OpenApiSecuritySchemeType.OpenIdConnect,
      openIdConnectUrl: 'https://id.test/.well-known/openid-configuration',
    };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/me', expose: true, auth: true }, ok),
        route({ method: 'GET', path: '/sso', expose: true, auth: AuthKind.OpenIdConnect }, ok),
      ],
      config: {
        development: true,
        auth: authenticate,
        openapi: { auth: { securitySchemes: { [AuthKind.HttpBearer]: bearer, [AuthKind.OpenIdConnect]: oidc } } },
      },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.components.securitySchemes).toEqual({ bearerAuth: bearer, openIdConnectAuth: oidc });
  });

  // VEC-144: the configured scheme used to be merged into the default one, so this apiKey scheme kept
  // `scheme: "bearer"` and `bearerFormat: "JWT"` (an invalid document) and the OAuth2 scheme kept the
  // placeholder authorizationCode flow (https://example.com/...) without the placeholder warning.
  // @behaviour OAS-048 OAS-049
  test('a scheme of another type replaces the default one (VEC-144)', async () => {
    const apiKey = { type: OpenApiSecuritySchemeType.ApiKey, name: 'X-Session', in: 'cookie' as const };
    const oauth = {
      type: OpenApiSecuritySchemeType.OAuth2,
      flows: { clientCredentials: { tokenUrl: 'https://id.test/token', scopes: { read: 'Read' } } },
    };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/me', expose: true, auth: true }, ok),
        route({ method: 'GET', path: '/m2m', expose: true, auth: AuthKind.OAuth2 }, ok),
      ],
      config: {
        development: true,
        auth: authenticate,
        openapi: { auth: { securitySchemes: { [AuthKind.HttpBearer]: apiKey, [AuthKind.OAuth2]: oauth } } },
      },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.components.securitySchemes).toEqual({ bearerAuth: apiKey, oauth2Auth: oauth });
  });

  // Each scheme below is given to every kind at once, so each kind's default meets a scheme of every type.
  // The http bearer one has no `bearerFormat`: the default HttpBearer scheme's `bearerFormat: "JWT"` must
  // not come back. mutualTLS exists only in OpenAPI 3.1, so on openapi-3.0 neither the mutualTLS scheme
  // nor the MutualTls route is checked.
  // @behaviour OAS-048
  test.each<[string, OpenAPISecurityScheme]>([
    ['apiKey', { type: 'apiKey', name: 'X-Session', in: 'cookie' }],
    ['http basic', { type: 'http', scheme: 'basic', description: 'E-mail and password.' }],
    ['http bearer', { type: 'http', scheme: 'bearer' }],
    ['http digest', { type: 'http', scheme: 'digest' }],
    [
      'oauth2 (no authorizationCode flow)',
      {
        type: 'oauth2',
        flows: {
          clientCredentials: { tokenUrl: 'https://id.test/token', scopes: { read: 'Read' } },
          password: { tokenUrl: 'https://id.test/token', scopes: {} },
        },
      },
    ],
    [
      'oauth2 (own authorizationCode flow)',
      {
        type: 'oauth2',
        flows: {
          authorizationCode: {
            authorizationUrl: 'https://id.test/authorize',
            tokenUrl: 'https://id.test/token',
            refreshUrl: 'https://id.test/refresh',
            scopes: { write: 'Write' },
          },
          implicit: { authorizationUrl: 'https://id.test/authorize', scopes: {} },
        },
      },
    ],
    ['openIdConnect', { type: 'openIdConnect', openIdConnectUrl: 'https://id.test/.well-known/openid-configuration' }],
    ['mutualTLS', { type: 'mutualTLS', description: 'Client certificate.' }],
  ])('a configured %s scheme replaces the default scheme of every kind', async (_, scheme) => {
    for (const target of ['openapi-3.0', 'draft-2020-12'] as const) {
      if (target === 'openapi-3.0' && scheme.type === 'mutualTLS') continue;
      const kinds = Object.values(AuthKind).filter((kind) => target !== 'openapi-3.0' || kind !== AuthKind.MutualTls);
      await using app = await startApp({
        routes: kinds.map((kind) => route({ method: 'GET', path: `/${kind}`, expose: true, auth: kind }, ok)),
        config: {
          development: true,
          auth: authenticate,
          openapi: { target, auth: { securitySchemes: Object.fromEntries(kinds.map((kind) => [kind, scheme])) } },
        },
      });
      const doc = await fetchValidDocument(app);

      for (const kind of kinds) {
        expect(doc.paths[`/${kind}`].get.security).toEqual([{ [DEFAULT_SCHEMES[kind][0]]: [] }]);
      }
      expect(doc.components.securitySchemes).toEqual(
        Object.fromEntries(kinds.map((kind) => [DEFAULT_SCHEMES[kind][0], scheme]))
      );
    }
  });

  // @behaviour OAS-047 OAS-048
  test('a replaced scheme under a renamed key is the one every operation of that kind references', async () => {
    const session = { type: OpenApiSecuritySchemeType.ApiKey, name: 'sid', in: 'cookie' as const };
    await using app = await startApp({
      routes: [
        route({ method: 'GET', path: '/me', expose: true, auth: true }, ok),
        route({ method: 'GET', path: '/admin', expose: true, auth: AuthKind.HttpBearer }, ok),
      ],
      config: {
        development: true,
        auth: authenticate,
        openapi: {
          auth: {
            securitySchemeNames: { [AuthKind.HttpBearer]: 'session' },
            securitySchemes: { [AuthKind.HttpBearer]: session },
          },
        },
      },
    });
    const doc = await fetchValidDocument(app);

    expect(doc.paths['/me'].get.security).toEqual([{ session: [] }]);
    expect(doc.paths['/admin'].get.security).toEqual([{ session: [] }]);
    expect(doc.components.securitySchemes).toEqual({ session });
  });

  // `openapi.auth` is documentation only: the handler, the routes it guards and the kind it is told
  // about are the same whatever the document says.
  // @behaviour OAS-050
  test('openapi.auth never changes runtime authentication', async () => {
    const seen: unknown[] = [];
    const recording: ProtectedHandler = (ctx, routeInfo) => {
      seen.push(routeInfo?.kind);
      return authenticate(ctx, routeInfo);
    };
    const routes = [
      route({ method: 'GET', path: '/me', expose: true, auth: true }, (ctx) => ({
        id: typeof ctx.authUser === 'object' ? ctx.authUser.id : undefined,
      })),
      route({ method: 'GET', path: '/open', expose: true, auth: false }, ok),
    ];
    const customised = {
      defaultKind: AuthKind.ApiKey,
      securitySchemeNames: { [AuthKind.ApiKey]: 'Key' },
      securitySchemes: {
        [AuthKind.ApiKey]: { type: OpenApiSecuritySchemeType.ApiKey, name: 'X-Key', in: 'query' as const },
      },
    };

    for (const auth of [undefined, customised]) {
      seen.length = 0;
      await using app = await startApp({ routes, config: { development: true, auth: recording, openapi: { auth } } });
      const doc = await fetchValidDocument(app);
      expect(doc.paths['/me'].get.security).toEqual([auth ? { Key: [] } : { bearerAuth: [] }]);

      // The query parameter the document now names does nothing; the handler still reads the header.
      expect((await app.fetch('/me?X-Key=anything')).status).toBe(401);
      const res = await app.fetch('/me', { headers: users.alice.headers });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ id: 'alice' });
      expect((await app.fetch('/open')).status).toBe(200);
      // `auth: true` is a plain auth route: the handler is not told a kind (docs/routing.md).
      expect(seen).toEqual([undefined, undefined]);
    }
  });
});

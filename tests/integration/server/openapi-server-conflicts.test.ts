import { describe, expect, it } from 'bun:test';
import { AuthManager } from '../../../src/auth/protected';
import { CacheManager } from '../../../src/cache/manager';
import { VectorRouter } from '../../../src/core/router';
import { VectorServer } from '../../../src/core/server';
import { MiddlewareManager } from '../../../src/middleware/manager';

function makeRouter() {
  const middleware = new MiddlewareManager();
  const auth = new AuthManager();
  const cache = new CacheManager();
  return new VectorRouter(middleware, auth, cache);
}

describe('OpenAPI server endpoints', () => {
  it('disables /openapi.json by default in production', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/health', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: false,
    });

    const response = (server as any).tryHandleOpenAPIRequest(new Request('http://localhost/openapi.json'));

    expect(response).toBeNull();
  });

  it('throws at startup for an unknown openapi target', () => {
    const router = makeRouter();

    expect(
      () =>
        new VectorServer(router, {
          development: true,
          openapi: { enabled: true, target: 'openapi-3.2' as any },
        })
    ).toThrow(/Invalid openapi\.target "openapi-3.2"/);

    expect(
      () =>
        new VectorServer(router, {
          development: true,
          openapi: { enabled: true, target: 'draft-2020-12' },
        })
    ).not.toThrow();
  });

  it('rejects user route conflicts with reserved openapi path', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/openapi.json', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: false,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects user route conflicts with reserved docs path when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/docs', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('does not reject /docs route when docs UI is disabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/docs', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: false,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).not.toThrow();
  });

  it('rejects user route conflicts with reserved docs asset path when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/_vector/openapi/docs.js', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects user route conflicts with reserved logo asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/_vector/openapi/logo_dark.svg', expose: true }, async () => ({ ok: true }));
    router.route({ method: 'GET', path: '/_vector/openapi/logo_white.svg', expose: true }, async () => ({ ok: true }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects user route conflicts with reserved favicon asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.route({ method: 'GET', path: '/_vector/openapi/favicon/site.webmanifest', expose: true }, async () => ({
      ok: true,
    }));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved openapi path', () => {
    const router = makeRouter();
    router.addStaticRoute('/openapi.json', new Response('shadow'));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved docs path when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/docs', new Response('shadow'));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved docs asset path when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/_vector/openapi/docs.js', new Response('shadow'));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved logo asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/_vector/openapi/logo_dark.svg', new Response('shadow'));
    router.addStaticRoute('/_vector/openapi/logo_white.svg', new Response('shadow'));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });

  it('rejects static route conflicts with reserved favicon asset paths when docs are enabled', () => {
    const router = makeRouter();
    router.addStaticRoute('/_vector/openapi/favicon/site.webmanifest', new Response('shadow'));

    const server = new VectorServer(router, {
      development: true,
      openapi: {
        enabled: true,
        path: '/openapi.json',
        docs: {
          enabled: true,
          path: '/docs',
        },
      },
    });

    expect(() => (server as any).validateReservedOpenAPIPaths()).toThrow(/reserved path conflict/i);
  });
});

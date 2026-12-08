import { describe, expect, test } from 'bun:test';
import { createResponse, route } from '../../src/index';
import { startApp } from './app';
import { type RouterVariant, routerMatrix, servedBy } from './router-matrix';

/** GET route at `variant.route` reporting, in headers (so HEAD sees them too), who served it and `params.id`. */
function probeRoute(variant: RouterVariant) {
  return route({ method: 'GET', path: variant.route, expose: true }, (ctx) =>
    createResponse(
      200,
      { ok: true },
      { headers: { 'x-served-by': servedBy(ctx.request), 'x-param-id': String(ctx.params.id ?? '') } }
    )
  );
}

describe('routerMatrix', () => {
  test.each(routerMatrix('/matrix'))('$name reaches the $router router', async (variant) => {
    await using app = await startApp({ routes: [probeRoute(variant)] });

    const res = await app.fetch(variant.path('v1'), { method: variant.method });

    expect(res.status).toBe(200);
    expect(res.headers.get('x-served-by')).toBe(variant.router);
    if (variant.method === 'HEAD') {
      expect(await res.text()).toBe('');
    }
  });

  test.each(
    routerMatrix('/matrix').filter((variant) => !variant.route.endsWith('*'))
  )('$name carries the value into ctx.params.id', async (variant) => {
    await using app = await startApp({ routes: [probeRoute(variant)] });

    const res = await app.fetch(variant.path('v42'), { method: variant.method });

    expect(res.headers.get('x-param-id')).toBe('v42');
  });

  test('covers both routers with HEAD, trailing slash, :param+, wildcard and percent-encoded variants', () => {
    const variants = routerMatrix('/m');

    expect(new Set(variants.map((variant) => variant.router))).toEqual(new Set(['native', 'js']));
    expect(variants.some((variant) => variant.method === 'HEAD')).toBe(true);
    expect(variants.some((variant) => variant.path('x').endsWith('/x/'))).toBe(true);
    expect(variants.some((variant) => variant.route === '/m/:id+')).toBe(true);
    expect(variants.some((variant) => variant.route === '/m/*')).toBe(true);
    expect(variants.some((variant) => variant.path('x') === '/m/%78')).toBe(true);
    expect(new Set(variants.map((variant) => variant.name)).size).toBe(variants.length);
  });

  test('rejects a base without a leading slash or with a trailing one', () => {
    expect(() => routerMatrix('items')).toThrow(/must start with/);
    expect(() => routerMatrix('/items/')).toThrow(/must start with/);
  });
});

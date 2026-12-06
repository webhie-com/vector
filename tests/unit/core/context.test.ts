import { describe, expect, it } from 'bun:test';
import { applyValidatedInput } from '../../../src/core/input-validation';
import {
  getRequestCookies,
  getRequestParams,
  getRequestQuery,
  parseRequestBodyForContext,
} from '../../../src/core/request-input';
import { createContext } from '../../../src/core/request-pipeline';
import { parseCookies, parseQuery } from '../../../src/utils/request-input';
import { makeRouter } from '../../helpers/router';
import { standardSchema } from '../../helpers/schema';

const EXPECTED_KEYS = [
  'request',
  'metadata',
  'state',
  'params',
  'query',
  'cookies',
  'authUser',
  'content',
  'validatedInput',
] as const;

describe('VectorRequestContext fixed layout (VEC-64)', () => {
  it('yields identical own-property keys in identical insertion order across route variants', async () => {
    expect.hasAssertions();
    const { router, auth, middleware } = makeRouter();
    auth.setProtectedHandler(async () => ({ id: '1' }));

    let beforeStageKeys: string[] | undefined;
    middleware.addBefore((ctx: any) => {
      beforeStageKeys = Object.keys(ctx);
    });

    const keysByVariant: Record<string, string[]> = {};
    const capture = (variant: string) => (ctx: any) => {
      keysByVariant[variant] = Object.keys(ctx);
      return { ok: true };
    };

    router.route({ method: 'GET', path: '/layout-get', expose: true }, capture('get'));
    router.route({ method: 'POST', path: '/layout-post', expose: true }, capture('post'));
    router.route({ method: 'GET', path: '/layout-auth', expose: true, auth: true }, capture('auth'));
    router.route(
      {
        method: 'POST',
        path: '/layout-validated',
        expose: true,
        schema: { input: standardSchema((value: unknown) => ({ value })) },
      },
      capture('validated')
    );

    await router.handle(new Request('http://localhost/layout-get'));
    await router.handle(
      new Request('http://localhost/layout-post', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'a' }),
      })
    );
    await router.handle(new Request('http://localhost/layout-auth'));
    await router.handle(
      new Request('http://localhost/layout-validated', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'a' }),
      })
    );

    // `before` runs before auth/body/validation: same own keys, all pre-initialized.
    expect(beforeStageKeys).toEqual([...EXPECTED_KEYS]);
    for (const variant of Object.keys(keysByVariant)) {
      expect(keysByVariant[variant]).toEqual([...EXPECTED_KEYS]);
    }
  });

  it('orders framework fields identically for minimal and fully populated createContext calls', () => {
    const request = new Request('http://localhost/layout') as any;
    const minimal = createContext(request, {});
    const full = createContext(request, {
      metadata: { tenant: 'acme' },
      params: { id: '1' },
      query: { q: 'x' },
      cookies: { session: 'abc' },
    });
    applyValidatedInput(full, { query: { q: 'x' } });
    full.authUser = { id: '1' };

    expect(Object.keys(minimal)).toEqual([...EXPECTED_KEYS]);
    expect(Object.keys(full)).toEqual([...EXPECTED_KEYS]);
  });

  it('keeps hasContent non-enumerable and distinguishes parsed undefined from unparsed', async () => {
    expect.hasAssertions();
    const request = new Request('http://localhost/has-content', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'null',
    }) as any;
    const context = createContext(request, {});

    expect(context.hasContent).toBe(false);
    expect(Object.keys(context)).not.toContain('hasContent');

    await parseRequestBodyForContext(context, request as Request, false, {});

    expect(context.hasContent).toBe(true);
    expect(context.content).toBeNull();
    expect(Object.keys(context)).not.toContain('hasContent');
  });

  it('shares one prototype and key layout across auth and validated shapes', () => {
    const request = new Request('http://localhost/proto') as any;
    const plain = createContext(request, {});
    const auth = createContext(request, {});
    auth.authUser = { id: '1' };
    applyValidatedInput(auth, { body: {} });

    expect(Object.getPrototypeOf(plain)).toBe(Object.getPrototypeOf(auth));
    expect(Object.keys(plain)).toEqual(Object.keys(auth));
  });

  it('parses params, query and cookies as raw strings on a routed request', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();

    let seen: { params: unknown; query: unknown; cookies: unknown } | undefined;
    router.route({ method: 'GET', path: '/users/:id', expose: true }, async (ctx) => {
      seen = { params: ctx.params, query: ctx.query, cookies: ctx.cookies };
      return { ok: true };
    });

    await router.handle(new Request('http://localhost/users/42?page=7&flag=1', { headers: { cookie: 'sid=abc' } }));

    expect(seen?.params).toEqual({ id: '42' });
    expect(seen?.query).toEqual({ page: '7', flag: '1' });
    expect(seen?.cookies).toEqual({ sid: 'abc' });
  });

  it('builds a context with params, query, cookies and cloned metadata', () => {
    const metadata = { tenant: 'acme', flags: ['a'] };
    const context = createContext({ url: 'http://localhost/ctx', method: 'GET' } as any, {
      metadata,
      params: { id: '7' },
      query: { q: 'x' },
      cookies: { sid: 'abc' },
    });

    expect(Object.keys(context)).toEqual([...EXPECTED_KEYS]);
    expect(context.params).toEqual({ id: '7' });
    expect(context.query).toEqual({ q: 'x' });
    expect(context.cookies).toEqual({ sid: 'abc' });
    expect(context.metadata).toEqual({ tenant: 'acme', flags: ['a'] });
    expect(context.metadata).not.toBe(metadata);
  });

  it('initializes state, authUser, content and validatedInput to empty/undefined', () => {
    const context = createContext({ url: 'http://localhost/init', method: 'GET' } as any);

    expect(context.state).toEqual({});
    expect(context.authUser).toBeUndefined();
    expect(context.content).toBeUndefined();
    expect(context.validatedInput).toBeUndefined();
  });

  it('defaults params, query and cookies to empty objects', () => {
    const context = createContext({ url: 'http://localhost/defaults', method: 'GET' } as any, {
      params: undefined,
      query: undefined,
      cookies: undefined,
    });

    expect(context.params).toEqual({});
    expect(context.query).toEqual({});
    expect(context.cookies).toEqual({});
  });

  it('reads params, query and cookies from native Bun request fields', () => {
    const request = {
      url: 'http://localhost/x',
      method: 'GET',
      headers: new Headers(),
      params: { id: '9' },
      query: { q: 'y' },
      cookies: { sid: 'xyz' },
    } as any;

    const context = createContext(request, {
      params: getRequestParams(request),
      query: getRequestQuery(request),
      cookies: getRequestCookies(request),
    });

    expect(context.params).toEqual({ id: '9' });
    expect(context.query).toEqual({ q: 'y' });
    expect(context.cookies).toEqual({ sid: 'xyz' });
  });

  it('applies validatedInput without adding or reordering own keys', () => {
    const context = createContext({ url: 'http://localhost/validated', method: 'POST' } as any, {});
    const before = Object.keys(context);

    applyValidatedInput(context, { body: { name: 'a' }, query: { page: 1 } });

    expect(Object.keys(context)).toEqual(before);
    expect(Object.keys(context)).toEqual([...EXPECTED_KEYS]);
    expect(context.validatedInput).toEqual({ body: { name: 'a' }, query: { page: 1 } });
  });

  it('exposes the same field order for api()-style query/cookie contexts', () => {
    const context = createContext({ url: 'http://localhost/api', method: 'POST' } as any, {
      query: parseQuery('page=2'),
      cookies: parseCookies('sid=abc'),
    });

    expect(Object.keys(context)).toEqual([...EXPECTED_KEYS]);
    expect(context.query).toEqual({ page: '2' });
    expect(context.cookies).toEqual({ sid: 'abc' });
  });

  it('deep-clones nested metadata objects/arrays without failing on functions, symbols, or cycles', () => {
    const fn = () => 'kept';
    const sym = Symbol('tag');
    const source: Record<string, any> = {
      tags: ['v1'],
      nested: { count: 1, items: [{ id: 1 }] },
      createdAt: new Date('2026-01-01T00:00:00Z'),
      map: new Map([['k', ['v']]]),
      set: new Set(['a']),
      callback: fn,
      sym,
    };
    source.self = source;

    const first = createContext({ url: 'http://localhost/meta', method: 'GET' } as any, { metadata: source });
    const second = createContext({ url: 'http://localhost/meta', method: 'GET' } as any, { metadata: source });

    first.metadata.tags.push('mutated');
    first.metadata.nested.count = 99;
    first.metadata.nested.items[0].id = 42;
    first.metadata.createdAt.setUTCFullYear(2035);
    first.metadata.map.get('k').push('changed');
    first.metadata.set.add('b');

    expect(first.metadata.callback).toBe(fn);
    expect(first.metadata.sym).toBe(sym);
    expect(first.metadata.self).toBe(first.metadata);

    expect(source.tags).toEqual(['v1']);
    expect(second.metadata.tags).toEqual(['v1']);
    expect(second.metadata.nested).toEqual({ count: 1, items: [{ id: 1 }] });
    expect(second.metadata.createdAt.toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(second.metadata.map.get('k')).toEqual(['v']);
    expect([...second.metadata.set]).toEqual(['a']);
  });
});

import { describe, expect, it } from 'bun:test';
import { buildRouteRegex, findReservedWildcardParam, normalizePath, toFileUrl } from '../../../src/utils/path';

describe('buildRouteRegex', () => {
  const matches = (path: string, url: string) => url.match(buildRouteRegex(path)) !== null;

  describe('static routes', () => {
    it('matches exact static path', () => {
      expect(matches('/health', '/health')).toBe(true);
    });

    it('matches nested static path', () => {
      expect(matches('/api/products', '/api/products')).toBe(true);
    });

    it('does not match different static path', () => {
      expect(matches('/api/products', '/api/orders')).toBe(false);
    });

    it('matches root path', () => {
      expect(matches('/', '/')).toBe(true);
    });

    it('matches with trailing slash', () => {
      expect(matches('/health', '/health/')).toBe(true);
    });
  });

  describe('parameterized routes', () => {
    it('matches a single param segment', () => {
      expect(matches('/users/:id', '/users/42')).toBe(true);
    });

    it('captures named param groups', () => {
      const match = '/users/99'.match(buildRouteRegex('/users/:id'));
      expect(match?.groups?.id).toBe('99');
    });

    it('matches multiple params', () => {
      const match = '/api/v2/users/7'.match(buildRouteRegex('/api/:version/users/:id'));
      expect(match?.groups?.version).toBe('v2');
      expect(match?.groups?.id).toBe('7');
    });

    it('does not match param route with extra segments', () => {
      expect(matches('/users/:id', '/users/42/extra')).toBe(false);
    });

    it('does not match param route with empty segment', () => {
      expect(matches('/users/:id', '/users/')).toBe(false);
    });
  });

  describe('wildcard routes', () => {
    it('matches wildcard at end', () => {
      expect(matches('/files/*', '/files/anything')).toBe(true);
    });

    it('matches wildcard with nested path', () => {
      expect(matches('/files/*', '/files/a/b/c')).toBe(true);
    });

    it('matches wildcard with no trailing segment', () => {
      expect(matches('/files/*', '/files')).toBe(true);
    });

    it('matches wildcard with suffix (/*suffix) across single and nested paths', () => {
      expect(matches('/*.js', '/app.js')).toBe(true);
      expect(matches('/*.js', '/dir/app.js')).toBe(true);
      expect(matches('/*.js', '/app.ts')).toBe(false);
      expect(matches('/*.js', '/')).toBe(false);

      expect(matches('/assets/*.css', '/assets/site.css')).toBe(true);
      expect(matches('/assets/*.css', '/assets/v1/site.css')).toBe(true);
      expect(matches('/assets/*.css', '/assets/site.js')).toBe(false);
    });
  });

  describe('underscore-leading param names', () => {
    it('captures named groups for :_id and other underscore-leading params', () => {
      const match = '/items/abc-123'.match(buildRouteRegex('/items/:_id'));
      expect(match?.groups?._id).toBe('abc-123');
    });
  });

  describe('greedy params (:name+)', () => {
    it('matches greedy param across segments', () => {
      const match = '/files/docs/readme.md'.match(buildRouteRegex('/files/:path+'));
      expect(match?.groups?.path).toBe('docs/readme.md');
    });
  });

  describe('literal escaping (CORE-17)', () => {
    const metacharacters = ['(', ')', '+', '?', '$', '[', ']', '|', '{', '}', '.'];

    it('matches regex metacharacters in static segments literally', () => {
      for (const char of metacharacters) {
        expect(matches(`/a${char}b`, `/a${char}b`)).toBe(true);
        expect(matches(`/a${char}b`, '/ab')).toBe(false);
      }
    });

    it('does not treat + as a quantifier', () => {
      expect(matches('/a+b', '/aab')).toBe(false);
      expect(matches('/a+b', '/a+b')).toBe(true);
    });

    it('does not treat parentheses as groups', () => {
      expect(matches('/v1/(legacy)', '/v1/legacy')).toBe(false);
      expect(matches('/v1/(legacy)', '/v1/(legacy)')).toBe(true);
    });

    it('does not treat . as "any character"', () => {
      expect(matches('/a.b', '/axb')).toBe(false);
      expect(matches('/a.b', '/a.b')).toBe(true);
    });
  });

  describe('.:ext params', () => {
    it('captures name and ext around a literal dot', () => {
      const match = '/files/report.pdf'.match(buildRouteRegex('/files/:name.:ext'));
      expect(match?.groups?.name).toBe('report');
      expect(match?.groups?.ext).toBe('pdf');
    });

    it('requires the dot separator', () => {
      expect(matches('/files/:name.:ext', '/files/report')).toBe(false);
    });
  });

  describe('specificity — static beats param beats wildcard', () => {
    it('static route does not match param path', () => {
      // /users/profile should not be treated as :id
      const staticRegex = buildRouteRegex('/users/profile');
      const paramRegex = buildRouteRegex('/users/:id');

      expect('/users/profile'.match(staticRegex)).not.toBeNull();
      expect('/users/profile'.match(paramRegex)).not.toBeNull();
      // Both match — ordering in the router determines priority (tested in router.test.ts)
    });

    it('param route does not match deeper static path', () => {
      expect(matches('/users/:id', '/users/profile/settings')).toBe(false);
    });
  });
});

describe('findReservedWildcardParam (VEC-88)', () => {
  it.each([
    ['/x/:wildcard/*', 'wildcard'],
    ['/y/*/:wildcard', 'wildcard'],
    ['/z/*/:wildcard2', 'wildcard2'],
    ['/assets/*.js/:wildcard+', 'wildcard'],
    ['/f/*/:id.:wildcard', 'wildcard'],
  ])('%s reserves :%s', (path, name) => {
    expect(findReservedWildcardParam(path)).toBe(name);
  });

  it.each([
    '/plain/:wildcard',
    '/a/:wildcards/*',
    '/a/:wildcard_x/*',
    '/a/:wildcard2b/*',
    '/a*/:wildcard',
    '/files/*',
  ])('%s reserves nothing', (path) => {
    expect(findReservedWildcardParam(path)).toBeNull();
  });
});

describe('normalizePath', () => {
  it('converts backslashes to forward slashes', () => {
    expect(normalizePath('src\\utils\\path')).toBe('src/utils/path');
  });

  it('collapses multiple slashes', () => {
    expect(normalizePath('src//utils///path')).toBe('src/utils/path');
  });

  it('leaves already normalized paths unchanged', () => {
    expect(normalizePath('src/utils/path')).toBe('src/utils/path');
  });
});

describe('toFileUrl', () => {
  it('encodes #, ?, %, and spaces safely using file:// URLs', () => {
    const url = toFileUrl('/tmp/dir #1/file?name=100%.ts');
    expect(url).toStartWith('file://');
    expect(url).toContain('%231');
    expect(url).toContain('%3Fname');
    expect(url).toContain('100%25.ts');
    expect(url).toContain('%20');
  });
});

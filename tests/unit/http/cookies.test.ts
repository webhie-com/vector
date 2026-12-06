import { describe, expect, it, spyOn } from 'bun:test';
import { createResponse, type ResponseCookie } from '../../../src/http';

function serializeCookie(cookie: ResponseCookie): string {
  const response = createResponse(200, { ok: true }, { cookies: [cookie] });
  return response.headers.getSetCookie()[0] as string;
}

// `bun test --rerun-each` re-evaluates this module per run, so the run count
// lives on globalThis (stable within the process) to pair with the src-level
// warn-once flag: only the first run may observe the warning.
const cookieGlobals = globalThis as { __vectorSameSiteNoneRuns?: number };

describe('serializeCookie (via createResponse)', () => {
  it('serializes valid cookies with all attributes', () => {
    const cookie = serializeCookie({
      name: 'session',
      value: 'token',
      domain: 'example.com',
      path: '/app',
      maxAge: 3600,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      partitioned: true,
      priority: 'High',
    });

    expect(cookie).toContain('session=token');
    expect(cookie).toContain('Domain=example.com');
    expect(cookie).toContain('Path=/app');
    expect(cookie).toContain('Max-Age=3600');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Partitioned');
    expect(cookie).toContain('Priority=High');
  });

  it('accepts RFC 6265 token names and cookie-octet values', () => {
    expect(serializeCookie({ name: 'a.b-c_d~e', value: '!#-:>[]~' })).toBe('a.b-c_d~e=!#-:>[]~');
  });

  it('throws TypeError for names outside the RFC 6265 token grammar', () => {
    expect(() => serializeCookie({ name: 'a b', value: 'x' })).toThrow(TypeError);
    expect(() => serializeCookie({ name: 'a b', value: 'x' })).toThrow('Invalid cookie name "a b"');
    expect(() => serializeCookie({ name: '', value: 'x' })).toThrow('Invalid cookie name ""');
    expect(() => serializeCookie({ name: 'a;b', value: 'x' })).toThrow('Invalid cookie name "a;b"');
    expect(() => serializeCookie({ name: 'a"b', value: 'x' })).toThrow('Invalid cookie name "a"b"');
  });

  it('throws TypeError for values containing characters outside cookie-octet', () => {
    expect(() => serializeCookie({ name: 'a', value: 'x; Domain=evil' })).toThrow(TypeError);
    expect(() => serializeCookie({ name: 'a', value: 'x; Domain=evil' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x"y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x,y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x\\y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x\ny' })).toThrow('Invalid cookie value for "a"');
  });

  it('throws TypeError for domain/path containing semicolons or control characters', () => {
    expect(() => serializeCookie({ name: 'a', value: 'x', domain: 'ex;ample.com' })).toThrow(
      'Invalid cookie domain for "a"'
    );
    expect(() => serializeCookie({ name: 'a', value: 'x', domain: 'ex\nample.com' })).toThrow(
      'Invalid cookie domain for "a"'
    );
    expect(() => serializeCookie({ name: 'a', value: 'x', path: '/a;/b' })).toThrow('Invalid cookie path for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x', path: '/a\tb' })).toThrow('Invalid cookie path for "a"');
  });

  it('adds Secure and warns once for SameSite=None without secure', () => {
    expect.hasAssertions();
    cookieGlobals.__vectorSameSiteNoneRuns = (cookieGlobals.__vectorSameSiteNoneRuns ?? 0) + 1;
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const first = serializeCookie({ name: 'a', value: 'x', sameSite: 'None' });
      const second = serializeCookie({ name: 'b', value: 'y', sameSite: 'None' });

      expect(first).toContain('SameSite=None');
      expect(first).toContain('Secure');
      expect(second).toContain('SameSite=None');
      expect(second).toContain('Secure');

      // The module-level warn-once flag can only fire on the first call in the
      // process; under `bun test --rerun-each` later runs must see no extra warning.
      const noneWarnings = warn.mock.calls.filter((args) => String(args[0]).includes('SameSite=None'));
      expect(noneWarnings).toHaveLength(cookieGlobals.__vectorSameSiteNoneRuns === 1 ? 1 : 0);
      if (cookieGlobals.__vectorSameSiteNoneRuns === 1) {
        expect(String(noneWarnings[0]![0])).toContain('"a"');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('does not warn when SameSite=None already sets secure', () => {
    expect.hasAssertions();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cookie = serializeCookie({ name: 'a', value: 'x', sameSite: 'None', secure: true });
      expect(cookie).toContain('SameSite=None');
      expect(cookie).toContain('Secure');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('passes raw string cookies through unchanged', () => {
    const response = createResponse(200, { ok: true }, { cookies: ['legacy=a; Domain=.old.example; Path=/'] });
    expect(response.headers.getSetCookie()).toEqual(['legacy=a; Domain=.old.example; Path=/']);
  });

  it('automatically adds Secure for Partitioned cookies without duplicating Secure', () => {
    const partitionedOnly = serializeCookie({ name: 'p', value: '1', partitioned: true });
    expect(partitionedOnly).toContain('Partitioned');
    expect(partitionedOnly).toContain('Secure');
    expect(partitionedOnly.match(/\bSecure\b/g)).toHaveLength(1);

    const withExplicitSecure = serializeCookie({ name: 'p', value: '1', partitioned: true, secure: true });
    expect(withExplicitSecure.match(/\bSecure\b/g)).toHaveLength(1);

    const withSameSiteNone = serializeCookie({ name: 'p', value: '1', partitioned: true, sameSite: 'None' });
    expect(withSameSiteNone.match(/\bSecure\b/g)).toHaveLength(1);
  });

  it('validates sameSite and priority at runtime (case-insensitive) and rejects attribute injection', () => {
    expect(serializeCookie({ name: 'a', value: 'x', sameSite: 'strict' as any, priority: 'low' as any })).toContain(
      'SameSite=Strict'
    );
    expect(serializeCookie({ name: 'a', value: 'x', sameSite: 'lax' as any, priority: 'high' as any })).toContain(
      'Priority=High'
    );

    expect(() => serializeCookie({ name: 'a', value: 'x', sameSite: 'Lax; Domain=.evil.com' as any })).toThrow(
      'Invalid cookie sameSite for "a"'
    );
    expect(() => serializeCookie({ name: 'a', value: 'x', sameSite: 123 as any })).toThrow(
      'Invalid cookie sameSite for "a"'
    );
    expect(() => serializeCookie({ name: 'a', value: 'x', priority: 'High; Path=/admin' as any })).toThrow(
      'Invalid cookie priority for "a"'
    );
    expect(() => serializeCookie({ name: 'a', value: 'x', priority: 'toString' as any })).toThrow(
      'Invalid cookie priority for "a"'
    );
  });

  it('rejects non-ASCII characters (>= 0x80) in cookie values per RFC 6265 cookie-octet', () => {
    expect(() => serializeCookie({ name: 'a', value: 'café' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x\u0080y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: '🍪' })).toThrow('Invalid cookie value for "a"');
  });
});

import { describe, expect, it, spyOn } from 'bun:test';
import { createResponse, type ResponseCookie } from '../../../src/http';

function serializeCookie(cookie: ResponseCookie, create = createResponse): string {
  const response = create(200, { ok: true }, { cookies: [cookie] });
  return response.headers.getSetCookie()[0] as string;
}

// The SameSite=None warning fires once per process, from a module-level flag. Any earlier test
// that sends such a cookie fires it first: one in this file, or in another file, since `bun test`
// shares modules across files (in any order under --randomize). The `?copy` query loads a second
// module instance, whose flag is unset.
async function loadHttpCopy(): Promise<{ createResponse: typeof createResponse }> {
  return import(`../../../src/http.ts?copy=${Math.random()}`);
}

describe('serializeCookie (via createResponse)', () => {
  // @behaviour COOKIE-003
  it('serializes valid cookies with all attributes', () => {
    const cookie = serializeCookie({
      name: 'session',
      value: 'token',
      domain: 'example.com',
      path: '/app',
      maxAge: 3600,
      expires: new Date(Date.UTC(2030, 0, 2, 3, 4, 5)),
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      partitioned: true,
      priority: 'High',
    });

    expect(cookie.startsWith('session=token')).toBe(true);
    expect(cookie).toContain('Domain=example.com');
    expect(cookie).toContain('Path=/app');
    expect(cookie).toContain('Max-Age=3600');
    expect(cookie).toContain('Expires=Wed, 02 Jan 2030 03:04:05 GMT');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Partitioned');
    expect(cookie).toContain('Priority=High');
  });

  // @behaviour COOKIE-003
  it('emits one Set-Cookie header per cookie object, and only the attributes it sets', () => {
    const response = createResponse(
      200,
      { ok: true },
      {
        cookies: [
          { name: 'a', value: '1' },
          { name: 'b', value: '2', expires: '2031-05-06T07:08:09Z', httpOnly: false, secure: false },
          { name: 'c', value: '', path: '/' },
        ],
      }
    );
    expect(response.headers.getSetCookie()).toEqual([
      'a=1',
      'b=2; Expires=Tue, 06 May 2031 07:08:09 GMT',
      'c=; Path=/',
    ]);
  });

  // @behaviour COOKIE-004 COOKIE-005
  it('accepts RFC 6265 token names and cookie-octet values', () => {
    expect(serializeCookie({ name: 'a.b-c_d~e', value: '!#-:>[]~' })).toBe('a.b-c_d~e=!#-:>[]~');
  });

  // @behaviour COOKIE-004
  it('throws TypeError for names outside the RFC 6265 token grammar', () => {
    expect(() => serializeCookie({ name: 'a b', value: 'x' })).toThrow(TypeError);
    expect(() => serializeCookie({ name: 'a b', value: 'x' })).toThrow('Invalid cookie name "a b"');
    expect(() => serializeCookie({ name: '', value: 'x' })).toThrow('Invalid cookie name ""');
    expect(() => serializeCookie({ name: 'a;b', value: 'x' })).toThrow('Invalid cookie name "a;b"');
    expect(() => serializeCookie({ name: 'a"b', value: 'x' })).toThrow('Invalid cookie name "a"b"');
  });

  // @behaviour COOKIE-005
  it('throws TypeError for values containing characters outside cookie-octet', () => {
    expect(() => serializeCookie({ name: 'a', value: 'x; Domain=evil' })).toThrow(TypeError);
    expect(() => serializeCookie({ name: 'a', value: 'x; Domain=evil' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x"y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x,y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x\\y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x\ny' })).toThrow('Invalid cookie value for "a"');
  });

  // @behaviour COOKIE-006
  it('throws TypeError for domain/path containing semicolons or control characters', () => {
    expect(() => serializeCookie({ name: 'a', value: 'x', domain: 'ex;ample.com' })).toThrow(
      'Invalid cookie domain for "a"'
    );
    expect(() => serializeCookie({ name: 'a', value: 'x', domain: 'ex\nample.com' })).toThrow(
      'Invalid cookie domain for "a"'
    );
    expect(() => serializeCookie({ name: 'a', value: 'x', path: '/a;/b' })).toThrow('Invalid cookie path for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x', path: '/a\tb' })).toThrow('Invalid cookie path for "a"');
    for (const bad of ['a\u0000b', 'a\u007fb', 'a\rb']) {
      expect(() => serializeCookie({ name: 'a', value: 'x', domain: bad })).toThrow(TypeError);
      expect(() => serializeCookie({ name: 'a', value: 'x', path: bad })).toThrow(TypeError);
    }
  });

  // @behaviour COOKIE-007
  it('adds Secure and warns once for SameSite=None without secure', async () => {
    expect.hasAssertions();
    const { createResponse: create } = await loadHttpCopy();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const first = serializeCookie({ name: 'a', value: 'x', sameSite: 'None' }, create);
      const second = serializeCookie({ name: 'b', value: 'y', sameSite: 'None' }, create);

      expect(first).toContain('SameSite=None');
      expect(first).toContain('Secure');
      expect(second).toContain('SameSite=None');
      expect(second).toContain('Secure');

      const noneWarnings = warn.mock.calls.filter((args) => String(args[0]).includes('SameSite=None'));
      expect(noneWarnings).toHaveLength(1);
      expect(String(noneWarnings[0]![0])).toContain('"a"');
    } finally {
      warn.mockRestore();
    }
  });

  // @behaviour COOKIE-007
  it('does not warn when SameSite=None already sets secure', async () => {
    expect.hasAssertions();
    // A fresh copy, so a warning would show even if an earlier test had already fired it.
    const { createResponse: create } = await loadHttpCopy();
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cookie = serializeCookie({ name: 'a', value: 'x', sameSite: 'None', secure: true }, create);
      expect(cookie).toContain('SameSite=None');
      expect(cookie).toContain('Secure');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  // VEC-123: Max-Age is delta-seconds. From 1e21 up it used to be sent with an exponent (`Max-Age=1e+21`),
  // which browsers drop, a fraction was truncated and NaN or ±Infinity were left out.
  // @behaviour COOKIE-010
  it('sends a safe-integer maxAge in plain decimal, the safe-integer limits, 0 and negatives included', () => {
    const maxAge = (value: number) => serializeCookie({ name: 'a', value: 'x', maxAge: value });
    expect(maxAge(Number.MAX_SAFE_INTEGER)).toBe('a=x; Max-Age=9007199254740991');
    expect(maxAge(-Number.MAX_SAFE_INTEGER)).toBe('a=x; Max-Age=-9007199254740991');
    expect(maxAge(3600)).toBe('a=x; Max-Age=3600');
    expect(maxAge(0)).toBe('a=x; Max-Age=0');
    expect(maxAge(-0)).toBe('a=x; Max-Age=0');
    expect(maxAge(-1)).toBe('a=x; Max-Age=-1');
  });

  // @behaviour COOKIE-010
  it('throws TypeError for a maxAge that is not a safe integer', () => {
    const invalid: unknown[] = [
      Number.MAX_SAFE_INTEGER + 1,
      -(Number.MAX_SAFE_INTEGER + 1),
      1e21,
      1.5,
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      '60',
      null,
    ];
    for (const maxAge of invalid) {
      const serialize = () => serializeCookie({ name: 'a', value: 'x', maxAge: maxAge as number });
      expect(serialize).toThrow(TypeError);
      expect(serialize).toThrow('Invalid cookie maxAge for "a"');
    }
  });

  // @behaviour COOKIE-008
  it('passes raw string cookies through unchanged', () => {
    // Not validated: a raw string the object form would reject is still sent as written.
    const raw = ['legacy=a; Domain=.old.example; Path=/', 'spaced=a b; SameSite=Whatever'];
    const response = createResponse(200, { ok: true }, { cookies: raw });
    expect(response.headers.getSetCookie()).toEqual(raw);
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

  // @behaviour COOKIE-005
  it('rejects non-ASCII characters (>= 0x80) in cookie values per RFC 6265 cookie-octet', () => {
    expect(() => serializeCookie({ name: 'a', value: 'café' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: 'x\u0080y' })).toThrow('Invalid cookie value for "a"');
    expect(() => serializeCookie({ name: 'a', value: '🍪' })).toThrow('Invalid cookie value for "a"');
  });
});

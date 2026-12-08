// Property suite: header names and header values whose tokens are case-insensitive (RFC 9110). Every
// decision Vector makes from such a token must ignore its case:
// - the cache-store rules (CACHE-012 Cache-Control `no-store`/`private`, CACHE-040/041 `Vary`);
// - the cache envelope encoding (CACHE-019: Content-Encoding and a UTF-8 charset decide utf8 vs base64);
// - body parsing by media type (`Application/JSON; Charset=UTF-8` is JSON);
// - `Vary: Origin` merging for CORS, and cookie `SameSite`/`Priority` values (COOKIE-003).
import { describe, expect, it } from 'bun:test';
import * as fc from 'fast-check';
import { isCacheableResponse, responseToEnvelope } from '../../src/cache/envelope';
import { createResponse } from '../../src/http';
import { mergeVary } from '../../src/utils/cors';
import { parseBody } from '../../src/utils/request-input';

const numRuns = Number(process.env.FC_NUM_RUNS ?? 100);
const params = { numRuns };

/** `token` with each letter upper- or lower-cased at random. */
function anyCase(token: string): fc.Arbitrary<string> {
  return fc
    .array(fc.boolean(), { minLength: token.length, maxLength: token.length })
    .map((upper) => [...token].map((char, i) => (upper[i] ? char.toUpperCase() : char.toLowerCase())).join(''));
}

const anyCaseOf = (...tokens: string[]) => fc.constantFrom(...tokens).chain(anyCase);
const space = fc.constantFrom('', ' ', '  ');

describe('cache-store rules ignore token case (property)', () => {
  // @behaviour CACHE-040 CACHE-041
  it('Vary naming only Accept-Encoding is stored; any other field name or * is not', () => {
    const field = fc.oneof(
      anyCaseOf('accept-encoding').map((name) => ({ name, storable: true })),
      anyCaseOf('cookie', 'authorization', 'accept-language', 'origin', 'user-agent', '*').map((name) => ({
        name,
        storable: false,
      }))
    );
    fc.assert(
      fc.property(fc.array(fc.tuple(space, field, space), { minLength: 1, maxLength: 4 }), (fields) => {
        const vary = fields.map(([before, { name }, after]) => `${before}${name}${after}`).join(',');
        const response = new Response('ok', { headers: { vary } });
        expect(isCacheableResponse(response)).toBe(fields.every(([, { storable }]) => storable));
      }),
      params
    );
  });

  // @behaviour CACHE-012
  it('Cache-Control with no-store or private, in any case, is never stored; other directives are', () => {
    const directive = fc.oneof(
      anyCaseOf('no-store', 'private').map((name) => ({ name, storable: false })),
      anyCaseOf('public', 'max-age=60', 'no-cache', 'must-revalidate').map((name) => ({ name, storable: true }))
    );
    fc.assert(
      fc.property(fc.array(directive, { minLength: 1, maxLength: 3 }), (directives) => {
        const response = new Response('ok', { headers: { 'cache-control': directives.map((d) => d.name).join(', ') } });
        expect(isCacheableResponse(response)).toBe(directives.every((d) => d.storable));
      }),
      params
    );
  });
});

describe('cache envelope encoding ignores token case (property)', () => {
  // @behaviour CACHE-019
  it('a non-identity Content-Encoding is stored as base64; identity text stays utf8', async () => {
    await fc.assert(
      fc.asyncProperty(anyCaseOf('gzip', 'br', 'deflate', 'identity'), async (encoding) => {
        const envelope = await responseToEnvelope(
          new Response('plain text', { headers: { 'content-type': 'text/plain', 'content-encoding': encoding } })
        );
        expect(envelope.bodyEncoding).toBe(encoding.toLowerCase() === 'identity' ? 'utf8' : 'base64');
      }),
      params
    );
  });

  // @behaviour CACHE-019
  it('a UTF-8 charset in any case (and quoted) stays utf8; another charset is base64', async () => {
    const charset = fc.oneof(
      anyCaseOf('utf-8', 'utf8').map((name) => ({ name, utf8: true })),
      anyCaseOf('iso-8859-1', 'utf-16le', 'windows-1252').map((name) => ({ name, utf8: false }))
    );
    await fc.assert(
      fc.asyncProperty(
        anyCaseOf('text/plain', 'application/json'),
        anyCase('charset'),
        charset,
        fc.boolean(),
        async (mediaType, param, { name, utf8 }, quoted) => {
          const value = quoted ? `"${name}"` : name;
          const envelope = await responseToEnvelope(
            new Response('abc', { headers: { 'content-type': `${mediaType}; ${param}=${value}` } })
          );
          expect(envelope.bodyEncoding).toBe(utf8 ? 'utf8' : 'base64');
        }
      ),
      params
    );
  });
});

describe('body parsing ignores media type case (property)', () => {
  const post = (contentType: string, body: string) =>
    new Request('http://localhost/', { method: 'POST', headers: { 'content-type': contentType }, body });

  // @behaviour BODY-001 BODY-002 BODY-003 BODY-006 BODY-008
  it('JSON, +json, urlencoded and text media types parse the same in any case, with any-case parameters', async () => {
    const kind = fc.oneof(
      anyCaseOf('application/json', 'application/vnd.api+json').map((type) => ({
        type,
        body: '{"a":[1]}',
        parsed: { a: [1] } as unknown,
      })),
      anyCaseOf('application/x-www-form-urlencoded').map((type) => ({
        type,
        body: 'a=1&a=2',
        parsed: { a: ['1', '2'] } as unknown,
      })),
      anyCaseOf('text/plain', 'text/csv').map((type) => ({ type, body: 'x,y', parsed: 'x,y' as unknown }))
    );
    await fc.assert(
      fc.asyncProperty(
        kind,
        anyCase('charset=utf-8'),
        fc.boolean(),
        async ({ type, body, parsed }, param, withParam) => {
          const contentType = withParam ? `${type}; ${param}` : type;
          expect(await parseBody(post(contentType, body), { mode: 'content' })).toEqual(parsed);
        }
      ),
      params
    );
  });
});

describe('CORS Vary merging and cookie attributes ignore case (property)', () => {
  // @behaviour CORS-005
  it('mergeVary adds Origin once, whatever case an existing Origin entry uses', () => {
    const entry = fc.oneof(anyCaseOf('origin'), fc.constantFrom('Accept-Encoding', 'Cookie', 'Accept'));
    fc.assert(
      fc.property(fc.array(entry, { maxLength: 4 }), (entries) => {
        const existing = entries.length > 0 ? entries.join(', ') : null;
        const merged = mergeVary(existing, 'Origin');
        const names = merged.split(',').map((name) => name.trim().toLowerCase());
        expect(names.filter((name) => name === 'origin')).toHaveLength(
          Math.max(1, entries.filter((e) => e.toLowerCase() === 'origin').length)
        );
        // Existing entries are kept as they were.
        if (existing !== null) expect(merged.startsWith(existing)).toBe(true);
      }),
      params
    );
  });

  // @behaviour COOKIE-003
  it('cookie sameSite and priority accept any case and are sent in their canonical form', () => {
    fc.assert(
      fc.property(anyCaseOf('strict', 'lax', 'none'), anyCaseOf('low', 'medium', 'high'), (sameSite, priority) => {
        const response = createResponse(200, 'ok', {
          contentType: 'text/plain',
          cookies: [
            { name: 'sid', value: 'v', secure: true, sameSite: sameSite as never, priority: priority as never },
          ],
        });
        const header = response.headers.get('set-cookie') ?? '';
        const canonical = (value: string) => value[0]!.toUpperCase() + value.slice(1).toLowerCase();
        expect(header).toContain(`SameSite=${canonical(sameSite)}`);
        expect(header).toContain(`Priority=${canonical(priority)}`);
      }),
      params
    );
  });
});

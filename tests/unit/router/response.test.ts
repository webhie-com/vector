import { describe, expect, it } from 'bun:test';
import ApiResponse, { createResponse } from '../../../src/http';
import { chunkedBody, makeRouter } from '../../helpers/router';

describe('Router — response customization', () => {
  it('throws a TypeError when an object body is created with a non-JSON content type', () => {
    expect(() => ApiResponse.success({ ok: true }, 'text/plain')).toThrow(TypeError);
    expect(() => ApiResponse.success({ ok: true }, 'text/plain')).toThrow(/text\/plain/);
    expect(() => ApiResponse.created({ ok: true }, 'text/html')).toThrow(TypeError);
  });

  it('returns 500 when a route result is an object with a non-JSON responseContentType', async () => {
    const { router } = makeRouter();
    router.setDevelopmentMode(false);

    router.route(
      { method: 'GET', path: '/plain-object-result', expose: true, responseContentType: 'text/plain' },
      async () => ({ ok: true })
    );

    const response = await router.handle(new Request('http://localhost/plain-object-result'));
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('Internal Server Error');
  });

  it('returns 500 when rawResponse is enabled and the route result is a plain object', async () => {
    const { router } = makeRouter();
    router.setDevelopmentMode(false);

    router.route({ method: 'GET', path: '/raw-object-result', expose: true, rawResponse: true }, async () => ({
      ok: true,
    }));

    const response = await router.handle(new Request('http://localhost/raw-object-result'));
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('Internal Server Error');
  });

  it('supports createResponse options with all cookie fields on live routes', async () => {
    const { router } = makeRouter();
    const expiresAt = new Date('2030-01-01T00:00:00Z');

    router.route({ method: 'GET', path: '/response-options-live', expose: true }, async () =>
      createResponse(
        201,
        { ok: true },
        {
          contentType: 'application/json; charset=utf-8',
          statusText: 'Created',
          headers: {
            'x-request-id': 'req-123',
            'cache-control': 'no-store',
          },
          cookies: [
            {
              name: 'session',
              value: 'token',
              domain: 'example.com',
              path: '/app',
              maxAge: 3600,
              expires: expiresAt,
              httpOnly: true,
              secure: true,
              sameSite: 'None',
              partitioned: true,
              priority: 'High',
            },
          ],
        }
      )
    );

    const response = await router.handle(new Request('http://localhost/response-options-live'));

    expect(response.status).toBe(201);
    expect(response.statusText).toBe('Created');
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('x-request-id')).toBe('req-123');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('{"ok":true}');

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const cookie = cookies[0];
    expect(cookie).toContain('session=token');
    expect(cookie).toContain('Domain=example.com');
    expect(cookie).toContain('Path=/app');
    expect(cookie).toContain('Max-Age=3600');
    expect(cookie).toContain(`Expires=${expiresAt.toUTCString()}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=None');
    expect(cookie).toContain('Partitioned');
    expect(cookie).toContain('Priority=High');
  });

  it('ignores invalid cookie fallback fields but keeps valid attributes', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/response-options-cookie-fallback', expose: true }, async () =>
      createResponse(
        200,
        { ok: true },
        {
          cookies: [
            {
              name: 'session',
              value: 'safe',
              maxAge: Number.NaN,
              expires: 'not-a-date',
              sameSite: 'Lax',
              path: '/',
            },
          ],
        }
      )
    );

    const response = await router.handle(new Request('http://localhost/response-options-cookie-fallback'));
    expect(response.status).toBe(200);

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const cookie = cookies[0];
    expect(cookie).toContain('session=safe');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).not.toContain('Max-Age=');
    expect(cookie).not.toContain('Expires=');
  });

  it('supports streaming responses from createResponse on live routes', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/stream-live-response-options', expose: true }, async () =>
      createResponse(206, chunkedBody(['live-', 'stream']), {
        contentType: 'text/plain; charset=utf-8',
        statusText: 'Partial Content',
        headers: { 'x-live-stream': '1' },
        cookies: ['live_stream=1; Path=/; HttpOnly'],
      })
    );

    const response = await router.handle(new Request('http://localhost/stream-live-response-options'));

    expect(response.status).toBe(206);
    expect(response.statusText).toBe('Partial Content');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-live-stream')).toBe('1');
    expect(await response.text()).toBe('live-stream');
    expect(response.headers.getSetCookie()).toEqual(['live_stream=1; Path=/; HttpOnly']);
  });

  it('preserves createResponse options for checkpoint-tagged responses', async () => {
    expect.hasAssertions();
    const { router } = makeRouter();
    const expiresAt = new Date('2032-02-03T04:05:06Z');
    let liveCalls = 0;

    router.route({ method: 'GET', path: '/response-options-checkpoint', expose: true }, async () => {
      liveCalls += 1;
      return { source: 'live' };
    });

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        const version = request.headers.get('x-vector-checkpoint-version');
        if (!version) {
          return null;
        }

        return createResponse(
          202,
          { source: 'checkpoint', version },
          {
            contentType: 'application/json; charset=utf-8',
            statusText: 'Accepted',
            headers: { 'x-checkpoint-source': 'gateway' },
            cookies: [
              {
                name: 'checkpoint_session',
                value: version,
                path: '/',
                maxAge: 120,
                expires: expiresAt,
                httpOnly: true,
                secure: true,
                sameSite: 'Lax',
                priority: 'Medium',
              },
            ],
          }
        );
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const checkpointResponse = await router.handle(
      new Request('http://localhost/response-options-checkpoint', {
        headers: { 'x-vector-checkpoint-version': '1.0.0' },
      })
    );

    expect(checkpointResponse.status).toBe(202);
    expect(checkpointResponse.statusText).toBe('Accepted');
    expect(checkpointResponse.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(checkpointResponse.headers.get('x-checkpoint-source')).toBe('gateway');
    expect(await checkpointResponse.json()).toEqual({ source: 'checkpoint', version: '1.0.0' });

    const checkpointCookies = checkpointResponse.headers.getSetCookie();
    expect(checkpointCookies).toHaveLength(1);
    const cookie = checkpointCookies[0];
    expect(cookie).toContain('checkpoint_session=1.0.0');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=120');
    expect(cookie).toContain(`Expires=${expiresAt.toUTCString()}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Priority=Medium');

    const liveResponse = await router.handle(new Request('http://localhost/response-options-checkpoint'));
    expect(liveResponse.status).toBe(200);
    expect(await liveResponse.json()).toEqual({ source: 'live' });
    expect(liveCalls).toBe(1);
  });

  it('preserves streaming responses for checkpoint-tagged requests', async () => {
    const { router } = makeRouter();

    router.route({ method: 'GET', path: '/stream-checkpoint-response-options', expose: true }, async () => ({
      source: 'live',
    }));

    router.setCheckpointGateway({
      handle: async (request: Request) => {
        if (!request.headers.get('x-vector-checkpoint-version')) {
          return null;
        }

        return createResponse(206, chunkedBody(['checkpoint-', 'stream']), {
          contentType: 'text/plain; charset=utf-8',
          statusText: 'Partial Content',
          headers: { 'x-checkpoint-stream': '1' },
          cookies: ['checkpoint_stream=1; Path=/; HttpOnly'],
        });
      },
      getRequestedVersion: (request: Request) => request.headers.get('x-vector-checkpoint-version'),
    } as any);

    const response = await router.handle(
      new Request('http://localhost/stream-checkpoint-response-options', {
        headers: { 'x-vector-checkpoint-version': '2.0.0' },
      })
    );

    expect(response.status).toBe(206);
    expect(response.statusText).toBe('Partial Content');
    expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(response.headers.get('x-checkpoint-stream')).toBe('1');
    expect(await response.text()).toBe('checkpoint-stream');
    expect(response.headers.getSetCookie()).toEqual(['checkpoint_stream=1; Path=/; HttpOnly']);
  });

  it('serializes plain object results for RFC 6838 +json responseContentType', async () => {
    const { router } = makeRouter();
    router.route(
      { method: 'GET', path: '/problem', expose: true, responseContentType: 'application/problem+json' },
      async () => ({ title: 'Conflict', status: 409 })
    );
    router.route(
      {
        method: 'GET',
        path: '/vnd-api',
        expose: true,
        responseContentType: 'application/vnd.api+json; charset=utf-8',
      },
      async () => ({ data: [{ id: '1' }] })
    );

    const problemRes = await router.handle(new Request('http://localhost/problem'));
    expect(problemRes.status).toBe(200);
    expect(problemRes.headers.get('content-type')).toBe('application/problem+json');
    expect(await problemRes.json()).toEqual({ title: 'Conflict', status: 409 });

    const vndRes = await router.handle(new Request('http://localhost/vnd-api'));
    expect(vndRes.status).toBe(200);
    expect(vndRes.headers.get('content-type')).toBe('application/vnd.api+json; charset=utf-8');
    expect(await vndRes.json()).toEqual({ data: [{ id: '1' }] });
  });

  it('propagates responseContentType when expose: false returns 403', async () => {
    const { router } = makeRouter();
    router.route(
      { method: 'GET', path: '/hidden-plain', expose: false, responseContentType: 'text/plain' },
      async () => 'never'
    );
    router.route(
      { method: 'GET', path: '/hidden-problem', expose: false, responseContentType: 'application/problem+json' },
      async () => ({ ok: true })
    );

    const plainRes = await router.handle(new Request('http://localhost/hidden-plain'));
    expect(plainRes.status).toBe(403);
    expect(plainRes.headers.get('content-type')).toBe('text/plain');

    const problemRes = await router.handle(new Request('http://localhost/hidden-problem'));
    expect(problemRes.status).toBe(403);
    expect(problemRes.headers.get('content-type')).toBe('application/problem+json');
    expect((await problemRes.json()) as Record<string, unknown>).toMatchObject({
      statusCode: 403,
      message: 'Forbidden',
    });
  });
});

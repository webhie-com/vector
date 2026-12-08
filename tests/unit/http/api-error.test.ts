import { describe, expect, it } from 'bun:test';
import { APIError, createResponse, depRoute, route } from '../../../src/http';
import { json } from '../../helpers/http';

describe('APIError', () => {
  describe('Error Response Creation', () => {
    it('should create 400 Bad Request', () => {
      const response = APIError.badRequest('Invalid input');
      expect(response.status).toBe(400);
    });

    it('should create 401 Unauthorized', () => {
      const response = APIError.unauthorized();
      expect(response.status).toBe(401);
    });

    it('should create 403 Forbidden', () => {
      const response = APIError.forbidden('Access denied');
      expect(response.status).toBe(403);
    });

    it('should create 404 Not Found', () => {
      const response = APIError.notFound('Resource not found');
      expect(response.status).toBe(404);
    });

    it('should create 409 Conflict', () => {
      const response = APIError.conflict('Resource already exists');
      expect(response.status).toBe(409);
    });

    it('should create 422 Unprocessable Entity', () => {
      const response = APIError.unprocessableEntity('Validation failed');
      expect(response.status).toBe(422);
    });

    it('should create 429 Too Many Requests', () => {
      const response = APIError.tooManyRequests('Rate limit exceeded');
      expect(response.status).toBe(429);
    });

    it('should create 500 Internal Server Error', () => {
      const response = APIError.internalServerError('Something went wrong');
      expect(response.status).toBe(500);
    });

    it('should create 503 Service Unavailable', () => {
      const response = APIError.serviceUnavailable('Service is down');
      expect(response.status).toBe(503);
    });
  });

  describe('Error Response Format', () => {
    it('should include error details in response body', async () => {
      const response = APIError.badRequest('Test error message');
      const body = await json<{ error: boolean; message: string; statusCode: number; timestamp: string }>(response);

      expect(body.error).toBe(true);
      expect(body.message).toBe('Test error message');
      expect(body.statusCode).toBe(400);
      expect(body.timestamp).toBeDefined();
    });

    it('should use default messages when not provided', async () => {
      const response = APIError.unauthorized();
      const body = await json<{ message: string }>(response);

      expect(body.message).toBe('Unauthorized');
    });

    it('should support custom content types', () => {
      const response = APIError.badRequest('Error', 'text/plain');
      expect(response.headers.get('content-type')).toBe('text/plain');
    });
  });

  describe('Custom Error Creation', () => {
    it('should create custom status code errors', () => {
      const response = APIError.custom(418, "I'm a teapot");
      expect(response.status).toBe(418);
    });

    it('should handle rate limit errors', () => {
      const response = APIError.rateLimitExceeded('Too many requests from this IP');
      expect(response.status).toBe(429);
    });

    it('should handle maintenance errors', () => {
      const response = APIError.maintenance('System under maintenance');
      expect(response.status).toBe(503);
    });
  });
});

describe('createResponse', () => {
  it('should create JSON responses by default', async () => {
    const response = createResponse(200, { success: true });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');

    const body = await json<{ success: boolean }>(response);
    expect(body.success).toBe(true);
  });

  // @behaviour RESP-011
  it('should handle different content types', async () => {
    const response = createResponse(200, 'Hello World', 'text/plain');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/plain');
    expect(await response.text()).toBe('Hello World');

    const html = createResponse(201, '<p>made</p>', 'text/html; charset=utf-8');
    expect(html.status).toBe(201);
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await html.text()).toBe('<p>made</p>');
  });

  it('should emit null body without default content-type for 204 and other null-body statuses', async () => {
    for (const status of [101, 204, 205, 304]) {
      const response = createResponse(status, null);
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
      expect(response.headers.get('content-type')).toBeNull();
      expect(await response.text()).toBe('');
    }
  });

  it('should serialize null data as JSON for normal statuses', async () => {
    const response = createResponse(200, null);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.text()).toBe('null');
  });

  it('should handle BigInt serialization', async () => {
    const data = { id: BigInt(123456789012345678901234567890n) };
    const response = createResponse(200, data);
    const body = await json<{ id: string }>(response);

    expect(body.id).toBe('123456789012345678901234567890');
  });

  it('should rethrow circular reference serialization errors', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() => createResponse(200, circular)).toThrow(TypeError);
  });

  // @behaviour RESP-010
  it('supports response options with headers and status text', async () => {
    const response = createResponse(
      201,
      { created: true },
      {
        statusText: 'Created',
        headers: { 'x-request-id': 'req-123' },
      }
    );

    expect(response.status).toBe(201);
    expect(response.statusText).toBe('Created');
    expect(response.headers.get('x-request-id')).toBe('req-123');
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({ created: true });

    const typed = createResponse(202, 'queued', {
      contentType: 'text/plain',
      statusText: 'Accepted',
      headers: new Headers({ 'retry-after': '5' }),
    });
    expect(typed.status).toBe(202);
    expect(typed.statusText).toBe('Accepted');
    expect(typed.headers.get('content-type')).toBe('text/plain');
    expect(typed.headers.get('retry-after')).toBe('5');
    expect(await typed.text()).toBe('queued');
  });

  it('appends multiple Set-Cookie headers from response options', () => {
    const response = createResponse(
      200,
      { ok: true },
      {
        cookies: [
          {
            name: 'session',
            value: 'abc',
            path: '/',
            httpOnly: true,
            sameSite: 'Lax',
          },
          'theme=dark; Path=/; Max-Age=3600',
        ],
      }
    );

    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(2);
    expect(cookies[0]).toContain('session=abc');
    expect(cookies[0]).toContain('Path=/');
    expect(cookies[0]).toContain('HttpOnly');
    expect(cookies[0]).toContain('SameSite=Lax');
    expect(cookies[1]).toBe('theme=dark; Path=/; Max-Age=3600');
  });

  it('treats application/json with charset as JSON content', async () => {
    const response = createResponse(
      200,
      { ok: true },
      {
        headers: { 'content-type': 'application/json; charset=utf-8' },
      }
    );

    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await response.text()).toBe('{"ok":true}');
  });

  it('serializes plain objects as JSON for RFC 6838 +json media types', async () => {
    const problem = createResponse(400, { title: 'Bad Input', detail: 'x' }, 'application/problem+json');
    expect(problem.headers.get('content-type')).toBe('application/problem+json');
    expect(await problem.json()).toEqual({ title: 'Bad Input', detail: 'x' });

    const vndApi = createResponse(200, { data: [] }, { contentType: 'application/vnd.api+json; charset=utf-8' });
    expect(vndApi.headers.get('content-type')).toBe('application/vnd.api+json; charset=utf-8');
    expect(await vndApi.json()).toEqual({ data: [] });
  });

  it('falls back to "null" when JSON.stringify returns undefined', async () => {
    for (const value of [() => {}, Symbol('sym'), { toJSON: () => undefined }]) {
      const response = createResponse(200, value);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/json');
      expect(await response.text()).toBe('null');
    }
  });

  it('falls back to application/json when contentType is empty or whitespace', async () => {
    const fromEmptyStr = createResponse(200, { ok: true }, '');
    expect(fromEmptyStr.headers.get('content-type')).toBe('application/json');
    expect(await fromEmptyStr.json()).toEqual({ ok: true });

    const fromEmptyOption = createResponse(200, { ok: true }, { contentType: '' });
    expect(fromEmptyOption.headers.get('content-type')).toBe('application/json');
    expect(await fromEmptyOption.json()).toEqual({ ok: true });

    const fromWhitespaceOption = createResponse(200, { ok: true }, { contentType: '   ' });
    expect(fromWhitespaceOption.headers.get('content-type')).toBe('application/json');
    expect(await fromWhitespaceOption.json()).toEqual({ ok: true });
  });

  it('preserves headers/cookies and emits null body for null-body statuses via options', async () => {
    const response = createResponse(304, { ignored: true }, { headers: { etag: '"v1"' }, cookies: ['a=1'] });
    expect(response.status).toBe(304);
    expect(response.body).toBeNull();
    expect(response.headers.get('content-type')).toBeNull();
    expect(response.headers.get('etag')).toBe('"v1"');
    expect(response.headers.getSetCookie()).toEqual(['a=1']);
  });
});

describe('route helper', () => {
  // @behaviour ROUTE-DEF-001
  it('returns a typed route definition without internal _handler field', () => {
    const definition = route(
      {
        method: 'GET',
        path: '/health',
      },
      async () => ({ ok: true })
    );

    expect(definition.entry).toEqual({ method: 'GET', path: '/health' });
    expect(definition.options.path).toBe('/health');
    expect(typeof definition.handler).toBe('function');
    expect('_handler' in definition).toBe(false);
    expect(Object.keys(definition).sort()).toEqual(['entry', 'handler', 'options']);

    const handler = () => 'created';
    const options = { method: 'POST', path: '/items/:id', auth: true, expose: false };
    const post = route(options, handler);
    expect(post.entry).toEqual({ method: 'POST', path: '/items/:id' });
    expect(post.options).toEqual(options);
    expect(post.handler).toBe(handler);
  });

  // @behaviour ROUTE-DEF-002
  it('depRoute marks the route definition as deprecated with the same route behavior', () => {
    const definition = depRoute(
      {
        method: 'GET',
        path: '/legacy-health',
      },
      async () => ({ ok: true })
    );

    expect(definition.entry).toEqual({ method: 'GET', path: '/legacy-health' });
    expect(definition.options.path).toBe('/legacy-health');
    expect(definition.options.deprecated).toBe(true);
    expect(typeof definition.handler).toBe('function');
    expect(Object.keys(definition).sort()).toEqual(['entry', 'handler', 'options']);
  });
});

// VEC-41: table-driven coverage of EVERY `APIError` helper. Iterating
// `Object.keys(APIError)` against `API_ERROR_EXPECTATIONS` means adding a new
// helper without a table entry fails `expect(Object.keys(APIError).sort())`
// below (acceptance criterion: no helper ships untested).
type NamedApiErrorHelper = Exclude<keyof typeof APIError, 'custom'>;

const API_ERROR_EXPECTATIONS: Record<NamedApiErrorHelper, { status: number; defaultMessage: string }> = {
  badRequest: { status: 400, defaultMessage: 'Bad Request' },
  unauthorized: { status: 401, defaultMessage: 'Unauthorized' },
  paymentRequired: { status: 402, defaultMessage: 'Payment Required' },
  forbidden: { status: 403, defaultMessage: 'Forbidden' },
  notFound: { status: 404, defaultMessage: 'Not Found' },
  methodNotAllowed: { status: 405, defaultMessage: 'Method Not Allowed' },
  notAcceptable: { status: 406, defaultMessage: 'Not Acceptable' },
  requestTimeout: { status: 408, defaultMessage: 'Request Timeout' },
  conflict: { status: 409, defaultMessage: 'Conflict' },
  gone: { status: 410, defaultMessage: 'Gone' },
  lengthRequired: { status: 411, defaultMessage: 'Length Required' },
  preconditionFailed: { status: 412, defaultMessage: 'Precondition Failed' },
  payloadTooLarge: { status: 413, defaultMessage: 'Payload Too Large' },
  uriTooLong: { status: 414, defaultMessage: 'URI Too Long' },
  unsupportedMediaType: { status: 415, defaultMessage: 'Unsupported Media Type' },
  rangeNotSatisfiable: { status: 416, defaultMessage: 'Range Not Satisfiable' },
  expectationFailed: { status: 417, defaultMessage: 'Expectation Failed' },
  imATeapot: { status: 418, defaultMessage: "I'm a teapot" },
  misdirectedRequest: { status: 421, defaultMessage: 'Misdirected Request' },
  unprocessableEntity: { status: 422, defaultMessage: 'Unprocessable Entity' },
  locked: { status: 423, defaultMessage: 'Locked' },
  failedDependency: { status: 424, defaultMessage: 'Failed Dependency' },
  tooEarly: { status: 425, defaultMessage: 'Too Early' },
  upgradeRequired: { status: 426, defaultMessage: 'Upgrade Required' },
  preconditionRequired: { status: 428, defaultMessage: 'Precondition Required' },
  tooManyRequests: { status: 429, defaultMessage: 'Too Many Requests' },
  requestHeaderFieldsTooLarge: { status: 431, defaultMessage: 'Request Header Fields Too Large' },
  unavailableForLegalReasons: { status: 451, defaultMessage: 'Unavailable For Legal Reasons' },
  internalServerError: { status: 500, defaultMessage: 'Internal Server Error' },
  notImplemented: { status: 501, defaultMessage: 'Not Implemented' },
  badGateway: { status: 502, defaultMessage: 'Bad Gateway' },
  serviceUnavailable: { status: 503, defaultMessage: 'Service Unavailable' },
  gatewayTimeout: { status: 504, defaultMessage: 'Gateway Timeout' },
  httpVersionNotSupported: { status: 505, defaultMessage: 'HTTP Version Not Supported' },
  variantAlsoNegotiates: { status: 506, defaultMessage: 'Variant Also Negotiates' },
  insufficientStorage: { status: 507, defaultMessage: 'Insufficient Storage' },
  loopDetected: { status: 508, defaultMessage: 'Loop Detected' },
  notExtended: { status: 510, defaultMessage: 'Not Extended' },
  networkAuthenticationRequired: { status: 511, defaultMessage: 'Network Authentication Required' },
  // Aliases for common use cases
  invalidArgument: { status: 422, defaultMessage: 'Invalid Argument' },
  rateLimitExceeded: { status: 429, defaultMessage: 'Rate Limit Exceeded' },
  maintenance: { status: 503, defaultMessage: 'Service Under Maintenance' },
};

interface ErrorBody {
  error: boolean;
  message: string;
  statusCode: number;
  timestamp: string;
}

describe('APIError table-driven coverage (every helper key)', () => {
  it('has exactly one expectation entry per APIError helper (new helpers must be added to the table)', () => {
    expect(Object.keys(APIError).sort()).toEqual([...Object.keys(API_ERROR_EXPECTATIONS), 'custom'].sort());
  });

  // 4xx helpers, 5xx helpers, aliases; the body shape with the given message; contentType.
  // @behaviour APIERR-001 APIERR-002 APIERR-003 APIERR-005 APIERR-006
  for (const name of Object.keys(API_ERROR_EXPECTATIONS) as NamedApiErrorHelper[]) {
    const { status, defaultMessage } = API_ERROR_EXPECTATIONS[name];
    const helper = APIError[name];

    describe(`APIError.${name}`, () => {
      it(`defaults: status ${status}, JSON body, default message, JSON content type`, async () => {
        const response = helper();

        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toBe('application/json');

        const body = await json<ErrorBody>(response);
        expect(body.error).toBe(true);
        expect(body.message).toBe(defaultMessage);
        expect(body.statusCode).toBe(status);
        expect(typeof body.timestamp).toBe('string');
        expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
      });

      it('custom message keeps status and body shape', async () => {
        const response = helper(`custom message for ${name}`);
        const body = await json<ErrorBody>(response);

        expect(response.status).toBe(status);
        expect(body).toEqual({
          error: true,
          message: `custom message for ${name}`,
          statusCode: status,
          timestamp: expect.any(String),
        });
      });

      it('custom content-type argument is passed through and the body stays JSON', async () => {
        const response = helper('boom', 'text/plain');

        expect(response.status).toBe(status);
        expect(response.headers.get('content-type')).toBe('text/plain');
        expect(JSON.parse(await response.text())).toEqual({
          error: true,
          message: 'boom',
          statusCode: status,
          timestamp: expect.any(String),
        });
      });
    });
  }

  // @behaviour APIERR-004
  it('APIError.custom: arbitrary status, message and content type', async () => {
    const response = APIError.custom(499, 'Client Closed Request', 'text/plain');
    expect(response.status).toBe(499);
    expect(response.headers.get('content-type')).toBe('text/plain');

    const jsonResponse = APIError.custom(499, 'Client Closed Request');
    const body = await json<ErrorBody>(jsonResponse);
    expect(body).toEqual({
      error: true,
      message: 'Client Closed Request',
      statusCode: 499,
      timestamp: expect.any(String),
    });
  });

  it('APIError.custom clamps non-integer or out-of-range status codes to 500', async () => {
    for (const invalidStatus of [0, 199, 600, 999, -1, 400.5, Number.NaN]) {
      const response = APIError.custom(invalidStatus, 'bad status');
      expect(response.status).toBe(500);
      const body = await json<ErrorBody>(response);
      expect(body.statusCode).toBe(500);
    }
  });
});
